export type TimerMode = 'normal' | 'repeat';
export type VolumeLevel = 'high' | 'low' | 'mute';
export type BodyColor = 'black' | 'white';
export type BarPosition = 'top' | 'bottom';
export type DialUnit = 'seconds' | 'minutes';
export type RepeatPhase = 'work' | 'break';

export type TimerStateKind =
  | 'normal-idle'
  | 'normal-set'
  | 'normal-countdown-run'
  | 'normal-countdown-pause'
  | 'normal-countup-run'
  | 'normal-countup-pause'
  | 'normal-alarm-cd'
  | 'normal-alarm-cu'
  | 'repeat-init'
  | 'repeat-set-work'
  | 'repeat-set-break'
  | 'repeat-set-count'
  | 'repeat-ready'
  | 'repeat-work-run'
  | 'repeat-break-run'
  | 'repeat-pause'
  | 'repeat-phase-alarm'
  | 'repeat-done-alarm';

export type AlarmKind = 'complete' | 'phase-switch';

export type EngineEvent =
  | { type: 'button-beep' }
  | { type: 'volume-sample'; volume: Exclude<VolumeLevel, 'mute'> }
  | { type: 'half-notify'; phase: 'normal' | RepeatPhase }
  | {
      type: 'alarm-start';
      kind: AlarmKind;
      durationMs: number;
      title: string;
      body: string;
    }
  | { type: 'alarm-stop' };

export interface PersistedTimerState {
  mode: TimerMode;
  normalSetSeconds: number; // 0 or 1..11999
  repeatWorkSeconds: number; // 0 or 1..11999
  repeatBreakSeconds: number; // 0 or 1..11999
  repeatCount: number; // 1..99
  repeatConfigured: boolean;
  halfNotifyEnabled: boolean;
  volume: VolumeLevel;
}

export interface DisplayInfo {
  id: number;
  label: string;
  isPrimary: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
}

export interface DesktopSettings {
  bodyColor: BodyColor;
  alwaysOnTop: boolean;
  compactControls: boolean;
  autoHideControlOnStart?: boolean;
  barPosition: BarPosition;
  barDisplayId: number | null;
  barThickness: number;
  barOpacity: number;
  timerOpacity: number;
  osNotification: boolean;
  flashTaskbar: boolean;
  windowBounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  timerPosition?: {
    x: number;
    y: number;
  };
}

export interface FullAppConfig {
  timer: PersistedTimerState;
  desktop: DesktopSettings;
}

export interface TimerSnapshot {
  mode: TimerMode;
  state: TimerStateKind;
  /** 表示する分 (0..199) */
  displayMinutes: number;
  /** 表示する秒 (0..59) */
  displaySeconds: number;
  /** 点灯する目盛り個数 (0..20) */
  litBars: number;
  /** なめらかなバー表示用の進捗率 (0.0..1.0) */
  barProgress: number;
  /** 現在の残り時間 (ms, カウントダウン系以外では 0) */
  remainingMs: number;
  /** 現在の経過時間 (ms, カウントアップ系以外では 0) */
  elapsedMs: number;
  /** 現在のフェーズ総時間 (ms) */
  totalMs: number;
  /** カウントアップ表示方向かどうか (左→右で増加 / 右→左で減少) */
  barDirection: 'countdown' | 'countup';
  /** 時間設定可能な状態で選択中の位。設定不可時は null */
  activeDialUnit: DialUnit | null;
  /** 数値表示を点滅させるべきか */
  blinkTime: boolean;
  /** リピート数表示を点滅させるべきか */
  blinkRepeatCount: boolean;
  /** リピートモードのアイコン表示状態 */
  repeatIcon: RepeatPhase | null;
  /** リピート数表示 (null の場合は非表示) */
  displayRepeatCount: number | null;
  /** 計測半分通知アイコンを点灯させるか（設定ONかつ非消音） */
  showHalfNotifyIcon: boolean;
  /** 計測半分通知設定そのもの */
  halfNotifyEnabled: boolean;
  /** 消音アイコンを点灯させるか */
  showMuteIcon: boolean;
  /** 現在の音量設定 */
  volume: VolumeLevel;
  /** 現在モード切替可能か */
  canSwitchMode: boolean;
  /** 現在 +/- 時間・リピート数ボタンで調整可能か */
  canAdjust: boolean;
  /** 計測中（またはアラーム中）かどうか */
  isRunning: boolean;
  /** アラーム鳴動中かどうか */
  isAlarming: boolean;
  /** 現在の状態説明（ツールチップ・アクセシビリティ用） */
  statusLabel: string;
}

export type AppViewMode = 'bar' | 'timer' | 'control' | 'preview';

export interface OverlaySyncPayload {
  snapshot: TimerSnapshot;
  desktop: DesktopSettings;
  syncedAtEpochMs: number;
}

export interface Clock {
  now(): number;
}

export const MAX_COUNTDOWN_SECONDS = 199 * 60 + 59; // 199分59秒 = 11999秒
export const MAX_COUNTUP_SECONDS = 199 * 60 + 59; // 199分59秒 = 11999秒
export const MAX_REPEAT_COUNT = 99;
export const MIN_REPEAT_COUNT = 1;
export const ALARM_COMPLETE_MS = 10_000;
export const ALARM_PHASE_SWITCH_MS = 3_000;
export const COUNTUP_MS_PER_BAR = 600_000; // 約10分 (600秒)
export const TOTAL_BARS = 20;
