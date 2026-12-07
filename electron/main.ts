import { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, screen, Tray } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

const APP_USER_MODEL_ID = 'com.yamgen.visual-bar-timer-plus';

// 設定・操作ウィンドウの標準サイズ
const CONTROL_WIDTH = 560;
const CONTROL_HEIGHT = 520;

// 画面上下バー（幅いっぱい × 4〜32px 可変。ウィンドウ自体は最大高さ固定の透過クリックスルー）
const BAR_DEFAULT_HEIGHT = 10;
const BAR_MIN_HEIGHT = 4;
const BAR_MAX_HEIGHT = 32;
const BAR_WINDOW_HEIGHT = BAR_MAX_HEIGHT;

// 時間表示オーバーレイ（縦50px・透過・ドラッグ移動対応）
const TIMER_WIDTH = 220;
const TIMER_HEIGHT = 50;
const TIMER_MARGIN_RIGHT = 14;
const TIMER_MARGIN_BOTTOM = 12;

type BarPosition = 'top' | 'bottom';

interface DisplayInfo {
  id: number;
  label: string;
  isPrimary: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
}

interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Point2D {
  x: number;
  y: number;
}

interface TimerDragState {
  offsetX: number;
  offsetY: number;
  lastX: number;
  lastY: number;
}

interface StoredConfig {
  timer?: Record<string, unknown>;
  desktop?: {
    bodyColor?: 'black' | 'white';
    alwaysOnTop?: boolean;
    compactControls?: boolean;
    autoHideControlOnStart?: boolean;
    barPosition?: BarPosition;
    barDisplayId?: number | null;
    barThickness?: number;
    barOpacity?: number;
    timerOpacity?: number;
    osNotification?: boolean;
    flashTaskbar?: boolean;
    windowBounds?: WindowBounds;
    timerPosition?: Point2D;
  };
}

let controlWindow: BrowserWindow | null = null;
let barWindow: BrowserWindow | null = null;
let timerWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let currentAlwaysOnTop = true;
let currentBarPosition: BarPosition = 'top';
let currentBarDisplayId: number | null = null;
let currentBarThickness = BAR_DEFAULT_HEIGHT;
let lastSyncPayload: unknown = null;
let timerDragState: TimerDragState | null = null;

function sanitizeBarThickness(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return BAR_DEFAULT_HEIGHT;
  return Math.max(BAR_MIN_HEIGHT, Math.min(BAR_MAX_HEIGHT, Math.round(val)));
}

function sanitizeBarDisplayId(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) return null;
  return val;
}

function getDisplayInfos(): DisplayInfo[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen
    .getAllDisplays()
    .map((d) => {
      const scale = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
      return {
        id: d.id,
        label: typeof d.label === 'string' ? d.label.trim() : '',
        isPrimary: d.id === primaryId,
        width: Math.round(d.bounds.width * scale),
        height: Math.round(d.bounds.height * scale),
        x: Math.round(d.bounds.x),
        y: Math.round(d.bounds.y),
      };
    })
    .sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      if (a.x !== b.x) return a.x - b.x;
      if (a.y !== b.y) return a.y - b.y;
      return a.id - b.id;
    });
}

function formatTrayDisplayLabel(display: DisplayInfo, index: number): string {
  const num = index + 1;
  const metaParts: string[] = [];
  if (display.width > 0 && display.height > 0) {
    metaParts.push(`${display.width}×${display.height}`);
  }
  if (display.isPrimary) {
    metaParts.push('メイン');
  }
  const meta = metaParts.length > 0 ? ` (${metaParts.join('・')})` : '';
  return display.label ? `${num}: ${display.label}${meta}` : `ディスプレイ ${num}${meta}`;
}

function resolveBarDisplay(displayId: number | null = currentBarDisplayId): Electron.Display {
  if (displayId !== null) {
    const matched = screen.getAllDisplays().find((d) => d.id === displayId);
    if (matched) return matched;
  }
  return screen.getPrimaryDisplay();
}

function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'vbt20-config.json');
}

function getAssetPath(filename: string): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', filename);
  }
  return path.join(__dirname, '..', 'assets', filename);
}

function readStoredConfig(): StoredConfig {
  try {
    const filePath = getConfigPath();
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as StoredConfig;
    }
  } catch {
    // 破損時は安全に初期値へフォールバック
  }
  return {};
}

function writeStoredConfig(config: StoredConfig): void {
  try {
    const filePath = getConfigPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf-8');
  } catch {
    // 書き込み失敗時は握りつぶしてクラッシュ防止
  }
}

function clampControlPosition(bounds?: WindowBounds): WindowBounds {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().workArea;

  const defaultBounds: WindowBounds = {
    width: CONTROL_WIDTH,
    height: CONTROL_HEIGHT,
    x: Math.round(primary.x + (primary.width - CONTROL_WIDTH) / 2),
    y: Math.round(primary.y + (primary.height - CONTROL_HEIGHT) / 2),
  };

  if (!bounds) {
    return defaultBounds;
  }

  const intersectsAny = displays.some((d) => {
    const wa = d.workArea;
    return (
      bounds.x + CONTROL_WIDTH > wa.x + 40 &&
      bounds.x < wa.x + wa.width - 40 &&
      bounds.y + CONTROL_HEIGHT > wa.y + 40 &&
      bounds.y < wa.y + wa.height - 40
    );
  });

  if (!intersectsAny) {
    return defaultBounds;
  }

  return {
    width: CONTROL_WIDTH,
    height: CONTROL_HEIGHT,
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
  };
}

function getBarBounds(
  position: BarPosition = currentBarPosition,
  displayId: number | null = currentBarDisplayId,
): WindowBounds {
  const wa = resolveBarDisplay(displayId).workArea;
  return {
    x: wa.x,
    y: position === 'bottom' ? wa.y + wa.height - BAR_WINDOW_HEIGHT : wa.y,
    width: wa.width,
    height: BAR_WINDOW_HEIGHT,
  };
}

function getDefaultCornerTimerBounds(): WindowBounds {
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(wa.x + wa.width - TIMER_WIDTH - TIMER_MARGIN_RIGHT),
    y: Math.round(wa.y + wa.height - TIMER_HEIGHT - TIMER_MARGIN_BOTTOM),
    width: TIMER_WIDTH,
    height: TIMER_HEIGHT,
  };
}

function resolveCornerTimerBounds(savedPos?: Point2D): WindowBounds {
  const fallback = getDefaultCornerTimerBounds();
  if (!savedPos || !Number.isFinite(savedPos.x) || !Number.isFinite(savedPos.y)) {
    return fallback;
  }

  const displays = screen.getAllDisplays();
  const visibleOnAny = displays.some((d) => {
    const b = d.bounds;
    return (
      savedPos.x + TIMER_WIDTH > b.x + 24 &&
      savedPos.x < b.x + b.width - 24 &&
      savedPos.y + TIMER_HEIGHT > b.y + 16 &&
      savedPos.y < b.y + b.height - 16
    );
  });

  if (!visibleOnAny) {
    return fallback;
  }

  return {
    x: Math.round(savedPos.x),
    y: Math.round(savedPos.y),
    width: TIMER_WIDTH,
    height: TIMER_HEIGHT,
  };
}

function persistControlBounds(): void {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  const bounds = controlWindow.getBounds();
  const current = readStoredConfig();
  writeStoredConfig({
    ...current,
    desktop: {
      ...current.desktop,
      windowBounds: {
        x: bounds.x,
        y: bounds.y,
        width: CONTROL_WIDTH,
        height: CONTROL_HEIGHT,
      },
    },
  });
}

function persistTimerPosition(pos?: Point2D): void {
  const current = readStoredConfig();
  writeStoredConfig({
    ...current,
    desktop: {
      ...current.desktop,
      timerPosition: pos,
    },
  });
}

function loadView(win: BrowserWindow, view: 'control' | 'bar' | 'timer'): void {
  const query: Record<string, string> = { view };
  if (view === 'bar') {
    query.barPosition = currentBarPosition;
    query.barThickness = String(currentBarThickness);
  }

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    const base = devServerUrl.endsWith('/') ? devServerUrl.slice(0, -1) : devServerUrl;
    const qs = new URLSearchParams(query).toString();
    void win.loadURL(`${base}/?${qs}`);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query,
    });
  }
}

function applyAlwaysOnTopToAll(flag: boolean): void {
  currentAlwaysOnTop = flag;
  if (barWindow && !barWindow.isDestroyed()) {
    barWindow.setAlwaysOnTop(flag, 'screen-saver');
  }
  if (timerWindow && !timerWindow.isDestroyed()) {
    timerWindow.setAlwaysOnTop(flag, 'screen-saver');
  }
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.setAlwaysOnTop(flag, 'floating');
  }
}

function syncBarWindowBounds(): void {
  if (!barWindow || barWindow.isDestroyed()) return;
  const nextBounds = getBarBounds(currentBarPosition, currentBarDisplayId);
  // Windows の透過ウィンドウで setResizable(true) を呼ぶと
  // WS_THICKFRAME 変更によりネイティブ枠・タイトルバーが露出する不具合があるため、
  // resizable は一切変更せず setBounds のみで位置と幅を更新する。
  // また、異なるDPI倍率のディスプレイ間を移動した際に幅が旧DPI基準でずれる
  // Electron/Windows の既知挙動を防ぐため、適用後チェックして必要時のみ再適用する。
  barWindow.setMinimumSize(1, BAR_WINDOW_HEIGHT);
  barWindow.setBounds(nextBounds, false);
  const applied = barWindow.getBounds();
  if (
    applied.x !== nextBounds.x ||
    applied.y !== nextBounds.y ||
    applied.width !== nextBounds.width ||
    applied.height !== nextBounds.height
  ) {
    barWindow.setBounds(nextBounds, false);
  }
}

function applyBarPosition(position: BarPosition): void {
  currentBarPosition = position === 'bottom' ? 'bottom' : 'top';
  syncBarWindowBounds();
  updateTrayMenu();
}

function applyBarDisplay(displayId: number | null): number | null {
  currentBarDisplayId = sanitizeBarDisplayId(displayId);
  syncBarWindowBounds();
  updateTrayMenu();
  return currentBarDisplayId;
}

function applyBarThickness(thickness: number): void {
  currentBarThickness = sanitizeBarThickness(thickness);
  // バーウィンドウ自体は BAR_WINDOW_HEIGHT 固定の透過クリックスルーとし、
  // 太さ変更はレンダラー側の CSS で滑らかに反映する
}

function showControlWindow(): void {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  if (controlWindow.isMinimized()) controlWindow.restore();
  controlWindow.show();
  controlWindow.focus();
}

function hideControlWindow(): void {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  controlWindow.hide();
}

function repositionOverlayWindows(): void {
  syncBarWindowBounds();
  if (timerWindow && !timerWindow.isDestroyed()) {
    const stored = readStoredConfig();
    timerWindow.setBounds(resolveCornerTimerBounds(stored.desktop?.timerPosition), false);
  }
}

function handleDisplaysChanged(): void {
  repositionOverlayWindows();
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('vbt:displays-changed', getDisplayInfos());
  }
  updateTrayMenu();
}

function resetTimerWindowPosition(): void {
  persistTimerPosition(undefined);
  if (timerWindow && !timerWindow.isDestroyed()) {
    timerWindow.setBounds(getDefaultCornerTimerBounds(), false);
  }
}

function sendControlCommand(command: string): void {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  controlWindow.webContents.send('vbt:tray-command', command);
}

function buildContextMenu(): Menu {
  const controlVisible = Boolean(
    controlWindow && !controlWindow.isDestroyed() && controlWindow.isVisible(),
  );
  const displays = getDisplayInfos();
  const displaySubmenu: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'プライマリ (自動)',
      type: 'radio',
      checked: currentBarDisplayId === null,
      click: () => sendControlCommand('set-bar-display:primary'),
    },
    { type: 'separator' },
    ...displays.map(
      (display, index): Electron.MenuItemConstructorOptions => ({
        label: formatTrayDisplayLabel(display, index),
        type: 'radio',
        checked: currentBarDisplayId === display.id,
        click: () => sendControlCommand(`set-bar-display:${display.id}`),
      }),
    ),
  ];

  return Menu.buildFromTemplate([
    {
      label: controlVisible ? '設定・操作画面を隠す' : '設定・操作画面を開く',
      click: () => {
        if (controlVisible) {
          hideControlWindow();
        } else {
          showControlWindow();
        }
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'スタート / ストップ (Space)',
      click: () => sendControlCommand('start-stop'),
    },
    {
      label: 'リセット (R)',
      click: () => sendControlCommand('reset'),
    },
    { type: 'separator' },
    {
      label: 'プリセット: ポモドーロ (25分 / 5分 × 4回)',
      click: () => sendControlCommand('preset-pomodoro'),
    },
    {
      label: 'プリセット: 60分カウントダウン',
      click: () => sendControlCommand('preset-60m'),
    },
    {
      label: 'プリセット: 15分カウントダウン',
      click: () => sendControlCommand('preset-15m'),
    },
    { type: 'separator' },
    {
      label: '常に最前面に表示 (T)',
      type: 'checkbox',
      checked: currentAlwaysOnTop,
      click: () => sendControlCommand('toggle-always-on-top'),
    },
    {
      label: currentBarPosition === 'top' ? 'バーを画面下部に移動' : 'バーを画面上部に移動',
      click: () => sendControlCommand('toggle-bar-position'),
    },
    {
      label: 'バーの表示ディスプレイ',
      submenu: displaySubmenu,
    },
    {
      label: '時間表示を右下に戻す',
      click: () => resetTimerWindowPosition(),
    },
    {
      label: '本体色切替 (クロ / シロ)',
      click: () => sendControlCommand('toggle-body-color'),
    },
    { type: 'separator' },
    {
      label: '終了',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function updateTrayMenu(): void {
  if (!tray) return;
  tray.setContextMenu(buildContextMenu());
}

function createTray(): void {
  const iconPath = getAssetPath('icon.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();

  tray = new Tray(icon);
  tray.setToolTip('Visual Bar Timer Plus (VBT20)');
  updateTrayMenu();

  tray.on('click', () => {
    if (!controlWindow || controlWindow.isDestroyed()) return;
    if (controlWindow.isVisible()) {
      controlWindow.focus();
    } else {
      showControlWindow();
    }
    updateTrayMenu();
  });
}

function createBarWindow(): void {
  const bounds = getBarBounds(currentBarPosition);
  barWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 1,
    minHeight: BAR_WINDOW_HEIGHT,
    maxHeight: BAR_WINDOW_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: currentAlwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  barWindow.removeMenu();
  barWindow.setMenuBarVisibility(false);
  syncBarWindowBounds();
  barWindow.setIgnoreMouseEvents(true);
  if (currentAlwaysOnTop) {
    barWindow.setAlwaysOnTop(true, 'screen-saver');
  }

  barWindow.once('ready-to-show', () => {
    if (barWindow && !barWindow.isDestroyed()) {
      barWindow.showInactive();
    }
  });

  barWindow.webContents.on('did-finish-load', () => {
    if (lastSyncPayload && barWindow && !barWindow.isDestroyed()) {
      barWindow.webContents.send('vbt:state-sync', lastSyncPayload);
    }
  });

  barWindow.on('closed', () => {
    barWindow = null;
  });

  loadView(barWindow, 'bar');
}

function createTimerWindow(): void {
  const stored = readStoredConfig();
  const bounds = resolveCornerTimerBounds(stored.desktop?.timerPosition);
  timerWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: TIMER_WIDTH,
    height: TIMER_HEIGHT,
    minWidth: TIMER_WIDTH,
    maxWidth: TIMER_WIDTH,
    minHeight: TIMER_HEIGHT,
    maxHeight: TIMER_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: currentAlwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  timerWindow.removeMenu();
  timerWindow.setMenuBarVisibility(false);
  timerWindow.setBounds(bounds, false);
  if (currentAlwaysOnTop) {
    timerWindow.setAlwaysOnTop(true, 'screen-saver');
  }

  timerWindow.once('ready-to-show', () => {
    if (timerWindow && !timerWindow.isDestroyed()) {
      timerWindow.showInactive();
    }
  });

  timerWindow.webContents.on('did-finish-load', () => {
    if (lastSyncPayload && timerWindow && !timerWindow.isDestroyed()) {
      timerWindow.webContents.send('vbt:state-sync', lastSyncPayload);
    }
  });

  timerWindow.on('closed', () => {
    timerWindow = null;
  });

  loadView(timerWindow, 'timer');
}

function createControlWindow(): void {
  const stored = readStoredConfig();
  const bounds = clampControlPosition(stored.desktop?.windowBounds);
  currentAlwaysOnTop = stored.desktop?.alwaysOnTop ?? true;
  currentBarPosition = stored.desktop?.barPosition === 'bottom' ? 'bottom' : 'top';
  currentBarDisplayId = sanitizeBarDisplayId(stored.desktop?.barDisplayId);
  currentBarThickness = sanitizeBarThickness(stored.desktop?.barThickness);

  const iconPath = getAssetPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');

  controlWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: CONTROL_WIDTH,
    height: CONTROL_HEIGHT,
    minWidth: CONTROL_WIDTH,
    maxWidth: CONTROL_WIDTH,
    minHeight: CONTROL_HEIGHT,
    maxHeight: CONTROL_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: currentAlwaysOnTop,
    skipTaskbar: false,
    hasShadow: false,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  controlWindow.removeMenu();
  controlWindow.setMenuBarVisibility(false);

  if (currentAlwaysOnTop) {
    controlWindow.setAlwaysOnTop(true, 'floating');
  }

  controlWindow.once('ready-to-show', () => {
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.show();
    }
  });

  let boundsTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      persistControlBounds();
    }, 300);
  };
  controlWindow.on('moved', scheduleBoundsSave);

  controlWindow.on('focus', () => {
    controlWindow?.flashFrame(false);
  });

  const notifyControlVisibility = (visible: boolean) => {
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.webContents.send('vbt:control-visibility', visible);
    }
  };

  controlWindow.on('show', () => {
    notifyControlVisibility(true);
    updateTrayMenu();
  });
  controlWindow.on('hide', () => {
    notifyControlVisibility(false);
    updateTrayMenu();
  });
  controlWindow.on('minimize', () => {
    notifyControlVisibility(false);
  });
  controlWindow.on('restore', () => {
    notifyControlVisibility(true);
  });

  controlWindow.on('close', (event) => {
    persistControlBounds();
    if (!isQuitting) {
      // 設定画面を閉じてもバー・時間表示オーバーレイは継続動作させる
      event.preventDefault();
      controlWindow?.hide();
      updateTrayMenu();
    }
  });

  controlWindow.on('closed', () => {
    controlWindow = null;
  });

  loadView(controlWindow, 'control');
}

function registerIpcHandlers(): void {
  ipcMain.handle('vbt:load-config', () => {
    return readStoredConfig();
  });

  ipcMain.handle('vbt:save-config', (_event, incoming: StoredConfig) => {
    const existing = readStoredConfig();
    writeStoredConfig({
      timer: incoming?.timer ?? existing.timer,
      desktop: {
        ...existing.desktop,
        ...incoming?.desktop,
        windowBounds: existing.desktop?.windowBounds,
        timerPosition: existing.desktop?.timerPosition,
      },
    });
  });

  ipcMain.handle('vbt:set-always-on-top', (_event, value: boolean) => {
    applyAlwaysOnTopToAll(Boolean(value));
    updateTrayMenu();
    return currentAlwaysOnTop;
  });

  ipcMain.handle('vbt:set-bar-position', (_event, position: BarPosition) => {
    applyBarPosition(position);
    return currentBarPosition;
  });

  ipcMain.handle('vbt:set-bar-thickness', (_event, thickness: number) => {
    applyBarThickness(thickness);
    return currentBarThickness;
  });

  ipcMain.handle('vbt:get-displays', () => {
    return getDisplayInfos();
  });

  ipcMain.handle('vbt:set-bar-display', (_event, displayId: number | null) => {
    return applyBarDisplay(displayId);
  });

  ipcMain.on('vbt:timer-drag-start', () => {
    if (!timerWindow || timerWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = timerWindow.getBounds();
    timerDragState = {
      offsetX: cursor.x - bounds.x,
      offsetY: cursor.y - bounds.y,
      lastX: bounds.x,
      lastY: bounds.y,
    };
  });

  ipcMain.on('vbt:timer-drag-move', () => {
    if (!timerWindow || timerWindow.isDestroyed() || !timerDragState) return;
    const cursor = screen.getCursorScreenPoint();
    const nextX = Math.round(cursor.x - timerDragState.offsetX);
    const nextY = Math.round(cursor.y - timerDragState.offsetY);
    if (nextX === timerDragState.lastX && nextY === timerDragState.lastY) return;
    timerDragState.lastX = nextX;
    timerDragState.lastY = nextY;
    // Windows の高DPI (125%/150%等) 環境で setPosition() を連続呼び出しすると
    // 丸め誤差が蓄積してウィンドウ幅が伸びる Electron の既知不具合を回避するため、
    // 常に固定サイズ (TIMER_WIDTH x TIMER_HEIGHT) を明示して setBounds() する
    timerWindow.setBounds(
      {
        x: nextX,
        y: nextY,
        width: TIMER_WIDTH,
        height: TIMER_HEIGHT,
      },
      false,
    );
  });

  ipcMain.on('vbt:timer-drag-end', () => {
    const finalPos = timerDragState
      ? { x: timerDragState.lastX, y: timerDragState.lastY }
      : null;
    timerDragState = null;
    if (!timerWindow || timerWindow.isDestroyed()) return;
    const pos =
      finalPos ??
      (() => {
        const bounds = timerWindow.getBounds();
        return { x: bounds.x, y: bounds.y };
      })();
    timerWindow.setBounds(
      {
        x: pos.x,
        y: pos.y,
        width: TIMER_WIDTH,
        height: TIMER_HEIGHT,
      },
      false,
    );
    persistTimerPosition(pos);
  });

  ipcMain.handle('vbt:reset-timer-position', () => {
    resetTimerWindowPosition();
  });

  ipcMain.handle('vbt:notify', (_event, payload: { title: string; body: string }) => {
    if (!Notification.isSupported()) return;
    const iconPath = getAssetPath('icon.png');
    const n = new Notification({
      title: payload.title,
      body: payload.body,
      silent: true,
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
    });
    n.on('click', () => {
      showControlWindow();
    });
    n.show();
  });

  ipcMain.handle('vbt:flash-frame', (_event, flag: boolean) => {
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.flashFrame(Boolean(flag));
    }
  });

  ipcMain.handle('vbt:minimize-to-tray', () => {
    hideControlWindow();
  });

  ipcMain.handle('vbt:open-control-window', () => {
    showControlWindow();
  });

  ipcMain.handle('vbt:hide-control-window', () => {
    hideControlWindow();
  });

  ipcMain.handle('vbt:close-app', () => {
    isQuitting = true;
    persistControlBounds();
    app.quit();
  });

  ipcMain.handle('vbt:show-context-menu', (event) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) ?? controlWindow;
    if (!targetWin || targetWin.isDestroyed()) return;
    buildContextMenu().popup({ window: targetWin });
  });

  ipcMain.on('vbt:broadcast-state', (_event, payload: unknown) => {
    lastSyncPayload = payload;
    if (barWindow && !barWindow.isDestroyed()) {
      barWindow.webContents.send('vbt:state-sync', payload);
    }
    if (timerWindow && !timerWindow.isDestroyed()) {
      timerWindow.webContents.send('vbt:state-sync', payload);
    }
  });

  ipcMain.handle('vbt:get-latest-state', () => {
    return lastSyncPayload;
  });

  ipcMain.handle('vbt:overlay-action', (_event, action: string) => {
    if (action === 'open-settings') {
      showControlWindow();
      return;
    }
    sendControlCommand(action);
  });
}

// 多重起動防止（Windowsで2重起動したら設定・操作ウィンドウを前面に表示）
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.setAppUserModelId(APP_USER_MODEL_ID);

  app.on('second-instance', () => {
    showControlWindow();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerIpcHandlers();
    createControlWindow();
    createBarWindow();
    createTimerWindow();
    createTray();

    screen.on('display-metrics-changed', handleDisplaysChanged);
    screen.on('display-added', handleDisplaysChanged);
    screen.on('display-removed', handleDisplaysChanged);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    persistControlBounds();
    if (barWindow && !barWindow.isDestroyed()) {
      barWindow.destroy();
    }
    if (timerWindow && !timerWindow.isDestroyed()) {
      timerWindow.destroy();
    }
  });
}
