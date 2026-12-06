import { DEFAULT_PERSISTED_TIMER_STATE } from '../core/timerEngine';
import { BarPosition, DesktopSettings, FullAppConfig, OverlaySyncPayload } from '../core/types';

interface WindowVbtDesktopApi {
  loadConfig: () => Promise<Partial<FullAppConfig> | null>;
  saveConfig: (config: FullAppConfig) => Promise<void>;
  setAlwaysOnTop: (value: boolean) => Promise<boolean>;
  setBarPosition: (position: BarPosition) => Promise<BarPosition>;
  setBarThickness: (thickness: number) => Promise<number>;
  startTimerDrag: () => void;
  moveTimerDrag: () => void;
  endTimerDrag: () => void;
  resetTimerPosition: () => Promise<void>;
  notify: (payload: { title: string; body: string }) => Promise<void>;
  flashFrame: (flag: boolean) => Promise<void>;
  minimizeToTray: () => Promise<void>;
  closeApp: () => Promise<void>;
  showContextMenu: () => Promise<void>;
  onTrayCommand: (callback: (command: string) => void) => () => void;
  broadcastState: (payload: OverlaySyncPayload) => void;
  getLatestState: () => Promise<OverlaySyncPayload | null>;
  onStateSync: (callback: (payload: OverlaySyncPayload) => void) => () => void;
  sendOverlayAction: (action: string) => Promise<void>;
  openControlWindow: () => Promise<void>;
  hideControlWindow: () => Promise<void>;
}

declare global {
  interface Window {
    vbtDesktop?: WindowVbtDesktopApi;
  }
}

const LOCAL_STORAGE_KEY = 'vbt20-desktop-config-v1';

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  bodyColor: 'black',
  alwaysOnTop: true,
  compactControls: false,
  autoHideControlOnStart: false,
  barPosition: 'top',
  barThickness: 10,
  barOpacity: 0.9,
  timerOpacity: 0.85,
  osNotification: true,
  flashTaskbar: true,
};

function sanitizeOpacity(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(0.15, Math.min(1, Math.round(val * 100) / 100));
}

function sanitizeBarPosition(val: unknown): BarPosition {
  return val === 'bottom' ? 'bottom' : 'top';
}

function sanitizeBarThickness(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return DEFAULT_DESKTOP_SETTINGS.barThickness;
  }
  return Math.max(4, Math.min(32, Math.round(val)));
}

export function isElectronEnv(): boolean {
  return typeof window !== 'undefined' && typeof window.vbtDesktop !== 'undefined';
}

export async function loadFullConfig(): Promise<FullAppConfig> {
  let raw: Partial<FullAppConfig> | null = null;

  if (window.vbtDesktop) {
    try {
      raw = await window.vbtDesktop.loadConfig();
    } catch {
      raw = null;
    }
  } else {
    try {
      const str = window.localStorage.getItem(LOCAL_STORAGE_KEY);
      if (str) raw = JSON.parse(str) as Partial<FullAppConfig>;
    } catch {
      raw = null;
    }
  }

  const rawDesktop = raw?.desktop;
  return {
    timer: {
      ...DEFAULT_PERSISTED_TIMER_STATE,
      ...(raw?.timer ?? {}),
    },
    desktop: {
      ...DEFAULT_DESKTOP_SETTINGS,
      ...(rawDesktop ?? {}),
      barPosition: sanitizeBarPosition(rawDesktop?.barPosition),
      barThickness: sanitizeBarThickness(rawDesktop?.barThickness),
      barOpacity: sanitizeOpacity(rawDesktop?.barOpacity, DEFAULT_DESKTOP_SETTINGS.barOpacity),
      timerOpacity: sanitizeOpacity(
        rawDesktop?.timerOpacity,
        DEFAULT_DESKTOP_SETTINGS.timerOpacity,
      ),
    },
  };
}

export async function saveFullConfig(config: FullAppConfig): Promise<void> {
  if (window.vbtDesktop) {
    try {
      await window.vbtDesktop.saveConfig(config);
    } catch {
      // ignore
    }
  } else {
    try {
      window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore
    }
  }
}

export async function applyAlwaysOnTop(value: boolean): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.setAlwaysOnTop(value);
  }
}

export async function applyBarPosition(position: BarPosition): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.setBarPosition(position);
  }
}

export async function applyBarThickness(thickness: number): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.setBarThickness(thickness);
  }
}

export function startTimerWindowDrag(): void {
  if (window.vbtDesktop) {
    window.vbtDesktop.startTimerDrag();
  }
}

export function moveTimerWindowDrag(): void {
  if (window.vbtDesktop) {
    window.vbtDesktop.moveTimerDrag();
  }
}

export function endTimerWindowDrag(): void {
  if (window.vbtDesktop) {
    window.vbtDesktop.endTimerDrag();
  }
}

export async function resetTimerWindowPosition(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.resetTimerPosition();
  }
}

export async function sendDesktopNotification(title: string, body: string): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.notify({ title, body });
  } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(title, { body, silent: true });
  }
}

export async function setTaskbarFlash(flag: boolean): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.flashFrame(flag);
  }
}

export async function minimizeToTray(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.minimizeToTray();
  }
}

export async function openControlWindow(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.openControlWindow();
  }
}

export async function hideControlWindow(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.hideControlWindow();
  }
}

export async function closeApplication(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.closeApp();
  }
}

export async function showNativeContextMenu(): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.showContextMenu();
  }
}

export function subscribeTrayCommands(handler: (command: string) => void): () => void {
  if (window.vbtDesktop) {
    return window.vbtDesktop.onTrayCommand(handler);
  }
  return () => {};
}

export function broadcastOverlayState(payload: OverlaySyncPayload): void {
  if (window.vbtDesktop) {
    window.vbtDesktop.broadcastState(payload);
  }
}

export async function getLatestOverlayState(): Promise<OverlaySyncPayload | null> {
  if (window.vbtDesktop) {
    try {
      return await window.vbtDesktop.getLatestState();
    } catch {
      return null;
    }
  }
  return null;
}

export function subscribeOverlayState(
  handler: (payload: OverlaySyncPayload) => void,
): () => void {
  if (window.vbtDesktop) {
    return window.vbtDesktop.onStateSync(handler);
  }
  return () => {};
}

export async function sendOverlayAction(action: string): Promise<void> {
  if (window.vbtDesktop) {
    await window.vbtDesktop.sendOverlayAction(action);
  }
}
