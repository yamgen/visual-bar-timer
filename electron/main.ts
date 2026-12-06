import { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, screen, Tray } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

const APP_USER_MODEL_ID = 'com.yamgen.visual-bar-timer-plus';

// 設定・操作ウィンドウの標準サイズ
const CONTROL_WIDTH = 560;
const CONTROL_HEIGHT = 420;

// 画面上部バー（幅いっぱい × 10px）
const BAR_HEIGHT = 10;

// 画面右下 残り時間オーバーレイ（縦50px・透過）
const TIMER_WIDTH = 220;
const TIMER_HEIGHT = 50;
const TIMER_MARGIN_RIGHT = 14;
const TIMER_MARGIN_BOTTOM = 12;

interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface StoredConfig {
  timer?: Record<string, unknown>;
  desktop?: {
    bodyColor?: 'black' | 'white';
    alwaysOnTop?: boolean;
    compactControls?: boolean;
    autoHideControlOnStart?: boolean;
    osNotification?: boolean;
    flashTaskbar?: boolean;
    windowBounds?: WindowBounds;
  };
}

let controlWindow: BrowserWindow | null = null;
let barWindow: BrowserWindow | null = null;
let timerWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let currentAlwaysOnTop = true;
let lastSyncPayload: unknown = null;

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

function getTopBarBounds(): WindowBounds {
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: BAR_HEIGHT,
  };
}

function getCornerTimerBounds(): WindowBounds {
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(wa.x + wa.width - TIMER_WIDTH - TIMER_MARGIN_RIGHT),
    y: Math.round(wa.y + wa.height - TIMER_HEIGHT - TIMER_MARGIN_BOTTOM),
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

function loadView(win: BrowserWindow, view: 'control' | 'bar' | 'timer'): void {
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    const base = devServerUrl.endsWith('/') ? devServerUrl.slice(0, -1) : devServerUrl;
    void win.loadURL(`${base}/?view=${view}`);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query: { view },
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
  if (barWindow && !barWindow.isDestroyed()) {
    barWindow.setBounds(getTopBarBounds());
  }
  if (timerWindow && !timerWindow.isDestroyed()) {
    timerWindow.setBounds(getCornerTimerBounds());
  }
}

function sendControlCommand(command: string): void {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  controlWindow.webContents.send('vbt:tray-command', command);
}

function buildContextMenu(): Menu {
  const controlVisible = Boolean(controlWindow && !controlWindow.isDestroyed() && controlWindow.isVisible());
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
  const bounds = getTopBarBounds();
  barWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 100,
    minHeight: BAR_HEIGHT,
    maxHeight: BAR_HEIGHT,
    useContentSize: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: currentAlwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  barWindow.setBounds(bounds);
  barWindow.setIgnoreMouseEvents(true);
  if (currentAlwaysOnTop) {
    barWindow.setAlwaysOnTop(true, 'screen-saver');
  }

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
  const bounds = getCornerTimerBounds();
  timerWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 140,
    minHeight: TIMER_HEIGHT,
    maxHeight: TIMER_HEIGHT,
    useContentSize: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: currentAlwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  timerWindow.setBounds(bounds);
  if (currentAlwaysOnTop) {
    timerWindow.setAlwaysOnTop(true, 'screen-saver');
  }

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

  const iconPath = getAssetPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');

  controlWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    useContentSize: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: currentAlwaysOnTop,
    skipTaskbar: false,
    hasShadow: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (currentAlwaysOnTop) {
    controlWindow.setAlwaysOnTop(true, 'floating');
  }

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

  controlWindow.on('show', () => updateTrayMenu());
  controlWindow.on('hide', () => updateTrayMenu());

  controlWindow.on('close', (event) => {
    persistControlBounds();
    if (!isQuitting) {
      // 設定画面を閉じても上部バー・右下残り時間オーバーレイは継続動作させる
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
      },
    });
  });

  ipcMain.handle('vbt:set-always-on-top', (_event, value: boolean) => {
    applyAlwaysOnTopToAll(Boolean(value));
    updateTrayMenu();
    return currentAlwaysOnTop;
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
    registerIpcHandlers();
    createControlWindow();
    createBarWindow();
    createTimerWindow();
    createTray();

    screen.on('display-metrics-changed', repositionOverlayWindows);
    screen.on('display-added', repositionOverlayWindows);
    screen.on('display-removed', repositionOverlayWindows);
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
