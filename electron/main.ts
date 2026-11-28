import { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, screen, Tray } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

const APP_USER_MODEL_ID = 'com.yamgen.visual-bar-timer-plus';

// VBT20本体(約152×36mm)＋天面操作バーのバランスに合わせた標準サイズ
const DEFAULT_WIDTH = 660;
const DEFAULT_HEIGHT = 204;
const MIN_WIDTH = 440;
const MIN_HEIGHT = 136;
const ASPECT_RATIO = DEFAULT_WIDTH / DEFAULT_HEIGHT;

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
    osNotification?: boolean;
    flashTaskbar?: boolean;
    windowBounds?: WindowBounds;
  };
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let currentAlwaysOnTop = true;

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

function clampBoundsToDisplays(bounds?: WindowBounds): WindowBounds {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().workArea;

  if (!bounds) {
    return {
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      x: Math.round(primary.x + primary.width - DEFAULT_WIDTH - 32),
      y: Math.round(primary.y + primary.height - DEFAULT_HEIGHT - 32),
    };
  }

  const width = Math.max(MIN_WIDTH, Math.round(bounds.width || DEFAULT_WIDTH));
  const height = Math.max(MIN_HEIGHT, Math.round(bounds.height || DEFAULT_HEIGHT));

  const intersectsAny = displays.some((d) => {
    const wa = d.workArea;
    return (
      bounds.x + width > wa.x + 40 &&
      bounds.x < wa.x + wa.width - 40 &&
      bounds.y + height > wa.y + 40 &&
      bounds.y < wa.y + wa.height - 40
    );
  });

  if (!intersectsAny) {
    return {
      width,
      height,
      x: Math.round(primary.x + primary.width - width - 32),
      y: Math.round(primary.y + primary.height - height - 32),
    };
  }

  return {
    width,
    height,
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
  };
}

function persistWindowBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  const current = readStoredConfig();
  writeStoredConfig({
    ...current,
    desktop: {
      ...current.desktop,
      windowBounds: bounds,
    },
  });
}

function sendTrayCommand(command: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('vbt:tray-command', command);
}

function buildContextMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: 'スタート / ストップ (Space)',
      click: () => sendTrayCommand('start-stop'),
    },
    {
      label: 'リセット (R)',
      click: () => sendTrayCommand('reset'),
    },
    { type: 'separator' },
    {
      label: 'プリセット: ポモドーロ (25分 / 5分 × 4回)',
      click: () => sendTrayCommand('preset-pomodoro'),
    },
    {
      label: 'プリセット: 60分カウントダウン',
      click: () => sendTrayCommand('preset-60m'),
    },
    {
      label: 'プリセット: 15分カウントダウン',
      click: () => sendTrayCommand('preset-15m'),
    },
    { type: 'separator' },
    {
      label: '常に最前面に表示 (T)',
      type: 'checkbox',
      checked: currentAlwaysOnTop,
      click: () => sendTrayCommand('toggle-always-on-top'),
    },
    {
      label: '本体色切替 (クロ / シロ)',
      click: () => sendTrayCommand('toggle-body-color'),
    },
    {
      label: 'ミニマル表示切替 (操作バー自動隠し)',
      click: () => sendTrayCommand('toggle-compact'),
    },
    { type: 'separator' },
    {
      label: '表示 / 前面へ',
      click: () => {
        if (!mainWindow) return;
        mainWindow.show();
        mainWindow.focus();
      },
    },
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
    if (!mainWindow) return;
    if (mainWindow.isVisible()) {
      mainWindow.focus();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createMainWindow(): void {
  const stored = readStoredConfig();
  const bounds = clampBoundsToDisplays(stored.desktop?.windowBounds);
  currentAlwaysOnTop = stored.desktop?.alwaysOnTop ?? true;

  const iconPath = getAssetPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: true,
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

  mainWindow.setAspectRatio(ASPECT_RATIO);
  mainWindow.on('will-resize', (event, newBounds) => {
    const adjustedWidth = Math.max(MIN_WIDTH, newBounds.width);
    const adjustedHeight = Math.max(MIN_HEIGHT, Math.round(adjustedWidth / ASPECT_RATIO));
    if (Math.abs(newBounds.height - adjustedHeight) > 2) {
      event.preventDefault();
      mainWindow?.setBounds({
        x: newBounds.x,
        y: newBounds.y,
        width: adjustedWidth,
        height: adjustedHeight,
      });
    }
  });
  if (currentAlwaysOnTop) {
    mainWindow.setAlwaysOnTop(true, 'floating');
  }

  // ウィンドウ移動・リサイズ時に位置をデバウンス保存
  let boundsTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      persistWindowBounds();
    }, 300);
  };
  mainWindow.on('moved', scheduleBoundsSave);
  mainWindow.on('resized', scheduleBoundsSave);

  mainWindow.on('focus', () => {
    mainWindow?.flashFrame(false);
  });

  mainWindow.on('close', (event) => {
    persistWindowBounds();
    if (!isQuitting && tray) {
      // 通常の終了ボタンではなくOS側閉じイベント時はそのまま終了可能にするため、
      // isQuitting を確認して終了処理する
      void event;
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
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
    currentAlwaysOnTop = Boolean(value);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(currentAlwaysOnTop, 'floating');
    }
    updateTrayMenu();
    return currentAlwaysOnTop;
  });

  ipcMain.handle('vbt:notify', (_event, payload: { title: string; body: string }) => {
    if (!Notification.isSupported()) return;
    const iconPath = getAssetPath('icon.png');
    const n = new Notification({
      title: payload.title,
      body: payload.body,
      silent: true, // サウンドはWeb Audio側のVBT20アラーム音で統一制御する
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
    });
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    n.show();
  });

  ipcMain.handle('vbt:flash-frame', (_event, flag: boolean) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.flashFrame(Boolean(flag));
    }
  });

  ipcMain.handle('vbt:minimize-to-tray', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
  });

  ipcMain.handle('vbt:close-app', () => {
    isQuitting = true;
    persistWindowBounds();
    app.quit();
  });

  ipcMain.handle('vbt:show-context-menu', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    buildContextMenu().popup({ window: mainWindow });
  });
}

// 多重起動防止（Windowsで2重起動したら既存ウィンドウを前面に表示）
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.setAppUserModelId(APP_USER_MODEL_ID);

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    registerIpcHandlers();
    createTray();
    createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    persistWindowBounds();
  });
}
