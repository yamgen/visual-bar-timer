import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { sanitizeBarDisplayId } from '../core/displayUtils';
import { DEFAULT_PERSISTED_TIMER_STATE } from '../core/timerEngine';
import {
  BarPosition,
  BodyColor,
  DesktopSettings,
  DialUnit,
  DisplayInfo,
  FullAppConfig,
  OverlaySyncPayload,
  TimerSnapshot,
  VolumeLevel,
} from '../core/types';

export interface InitialControlState {
  snapshot: TimerSnapshot;
  desktop: DesktopSettings;
  displays: DisplayInfo[];
  syncedAtEpochMs: number;
}

export interface DesktopSettingsPatch {
  bodyColor?: BodyColor;
  alwaysOnTop?: boolean;
  autoHideControlOnStart?: boolean;
  barPosition?: BarPosition;
  barDisplayId?: number | null;
  barThickness?: number;
  barOpacity?: number;
  timerOpacity?: number;
  osNotification?: boolean;
  flashTaskbar?: boolean;
}

const LOCAL_STORAGE_KEY = 'vbt20-desktop-config-v1';

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  bodyColor: 'black',
  alwaysOnTop: true,
  compactControls: false,
  autoHideControlOnStart: false,
  barPosition: 'top',
  barDisplayId: null,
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

export function sanitizeDisplayList(raw: unknown): DisplayInfo[] {
  if (!Array.isArray(raw)) return [];
  const result: DisplayInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    const id = sanitizeBarDisplayId(d.id);
    if (id === null) continue;
    result.push({
      id,
      label: typeof d.label === 'string' ? d.label : '',
      isPrimary: Boolean(d.isPrimary),
      width: typeof d.width === 'number' && Number.isFinite(d.width) ? Math.round(d.width) : 0,
      height: typeof d.height === 'number' && Number.isFinite(d.height) ? Math.round(d.height) : 0,
      x: typeof d.x === 'number' && Number.isFinite(d.x) ? Math.round(d.x) : 0,
      y: typeof d.y === 'number' && Number.isFinite(d.y) ? Math.round(d.y) : 0,
    });
  }
  return result;
}

export function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// Legacy alias kept for overlayViews.ts preview compatibility
export function isElectronEnv(): boolean {
  return isTauriEnv();
}

// ============================================================================
// Tauri v2 Backend Commands (Rust TimerEngine + Native Win32 Overlays)
// ============================================================================

export async function tauriGetInitialState(): Promise<InitialControlState> {
  const res = await invoke<InitialControlState>('get_initial_state');
  return {
    ...res,
    displays: sanitizeDisplayList(res.displays),
  };
}

export function tauriPressStartStop(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_start_stop');
}

export function tauriPressReset(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_reset');
}

export function tauriPressAllReset(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_all_reset');
}

export function tauriPressMode(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_mode');
}

export function tauriPressHalfNotify(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_half_notify');
}

export function tauriSetVolume(volume: VolumeLevel): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_set_volume', { volume });
}

export function tauriCycleVolume(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_cycle_volume');
}

export function tauriSetDialUnit(unit: DialUnit): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_set_dial_unit', { unit });
}

export function tauriPressDialPush(): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_press_dial_push');
}

export function tauriAdjustDelta(delta: number): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_adjust_delta', { delta });
}

export function tauriHandleCommand(command: string): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_handle_command', { command });
}

export function tauriUpdateDesktopSettings(
  patch: DesktopSettingsPatch,
): Promise<OverlaySyncPayload> {
  return invoke<OverlaySyncPayload>('cmd_update_desktop_settings', { patch });
}

export function tauriResetTimerPosition(): Promise<void> {
  return invoke<void>('cmd_reset_timer_position');
}

export function tauriHideControlWindow(): Promise<void> {
  return invoke<void>('cmd_hide_control_window');
}

export function tauriCloseApp(): Promise<void> {
  return invoke<void>('cmd_close_app');
}

export function tauriShowContextMenu(): Promise<void> {
  return invoke<void>('cmd_show_context_menu');
}

export function tauriStartControlDrag(): Promise<void> {
  return getCurrentWindow().startDragging();
}

export function tauriSubscribeStateSync(
  handler: (payload: OverlaySyncPayload) => void,
): () => void {
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<OverlaySyncPayload>('vbt:state-sync', (event) => {
    handler(event.payload);
  }).then((fn) => {
    if (disposed) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function tauriSubscribeDisplaysChanged(
  handler: (displays: DisplayInfo[]) => void,
): () => void {
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<unknown>('vbt:displays-changed', (event) => {
    handler(sanitizeDisplayList(event.payload));
  }).then((fn) => {
    if (disposed) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

// ============================================================================
// Browser Preview Fallbacks (used only when running outside Tauri via `npm run dev:vite`)
// ============================================================================

export async function loadFullConfig(): Promise<FullAppConfig> {
  let raw: Partial<FullAppConfig> | null = null;
  try {
    const str = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (str) raw = JSON.parse(str) as Partial<FullAppConfig>;
  } catch {
    raw = null;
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
      barDisplayId: sanitizeBarDisplayId(rawDesktop?.barDisplayId),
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
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore
  }
}

export async function getAvailableDisplays(): Promise<DisplayInfo[]> {
  if (typeof window !== 'undefined' && window.screen) {
    return [
      {
        id: 0,
        label: '現在の画面',
        isPrimary: true,
        width: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
        height: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
        x: 0,
        y: 0,
      },
    ];
  }
  return [];
}

export function startTimerWindowDrag(): void {}
export function moveTimerWindowDrag(): void {}
export function endTimerWindowDrag(): void {}

export async function sendDesktopNotification(title: string, body: string): Promise<void> {
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(title, { body, silent: true });
  }
}
