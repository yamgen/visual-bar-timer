import {
  computeCountdownBars,
  computeCountdownProgress,
  computeCountupBars,
  computeCountupProgress,
  splitMinutesSeconds,
} from './barMath';
import {
  ALARM_COMPLETE_MS,
  ALARM_PHASE_SWITCH_MS,
  Clock,
  DialUnit,
  EngineEvent,
  MAX_COUNTDOWN_SECONDS,
  MAX_COUNTUP_SECONDS,
  MAX_REPEAT_COUNT,
  MIN_REPEAT_COUNT,
  PersistedTimerState,
  RepeatPhase,
  TimerMode,
  TimerSnapshot,
  TimerStateKind,
  TOTAL_BARS,
  VolumeLevel,
} from './types';

export type EngineListener = (event: EngineEvent) => void;

export const DEFAULT_PERSISTED_TIMER_STATE: PersistedTimerState = {
  mode: 'normal',
  normalSetSeconds: 0,
  repeatWorkSeconds: 0,
  repeatBreakSeconds: 0,
  repeatCount: 1,
  repeatConfigured: false,
  halfNotifyEnabled: false,
  volume: 'low',
};

function sanitizeCountdownSeconds(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(MAX_COUNTDOWN_SECONDS, Math.floor(val)));
}

function sanitizeRepeatCount(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return MIN_REPEAT_COUNT;
  return Math.max(MIN_REPEAT_COUNT, Math.min(MAX_REPEAT_COUNT, Math.floor(val)));
}

function sanitizeVolume(val: unknown): VolumeLevel {
  return val === 'high' || val === 'low' || val === 'mute' ? val : 'low';
}

function sanitizeMode(val: unknown): TimerMode {
  return val === 'repeat' ? 'repeat' : 'normal';
}

export class TimerEngine {
  private readonly clock: Clock;
  private readonly listeners = new Set<EngineListener>();

  // 永続化対象の状態
  private mode: TimerMode = 'normal';
  private normalSetSeconds = 0;
  private repeatWorkSeconds = 0;
  private repeatBreakSeconds = 0;
  private repeatCount = 1;
  private repeatConfigured = false;
  private halfNotifyEnabled = false;
  private volume: VolumeLevel = 'low';

  // ランタイム状態
  private state: TimerStateKind = 'normal-idle';
  private dialUnit: DialUnit = 'minutes';

  // 単調クロック計測管理
  private runStartAtMs = 0;
  private phaseTotalMs = 0;
  private accumulatedElapsedMs = 0;
  private halfNotified = false;

  // リピート実行時コンテキスト
  private remainingRepeatCount = 1;
  private activeRepeatPhase: RepeatPhase = 'work';
  private nextRepeatPhaseAfterAlarm: RepeatPhase = 'break';

  // アラーム管理
  private alarmStartAtMs = 0;
  private alarmDurationMs = 0;

  constructor(
    initial?: Partial<PersistedTimerState>,
    clock: Clock = { now: () => performance.now() },
  ) {
    this.clock = clock;
    if (initial) {
      this.mode = sanitizeMode(initial.mode);
      this.normalSetSeconds = sanitizeCountdownSeconds(initial.normalSetSeconds);
      this.repeatWorkSeconds = sanitizeCountdownSeconds(initial.repeatWorkSeconds);
      this.repeatBreakSeconds = sanitizeCountdownSeconds(initial.repeatBreakSeconds);
      this.repeatCount = sanitizeRepeatCount(initial.repeatCount);
      this.repeatConfigured =
        Boolean(initial.repeatConfigured) &&
        this.repeatWorkSeconds >= 1 &&
        this.repeatBreakSeconds >= 1;
      this.halfNotifyEnabled = Boolean(initial.halfNotifyEnabled);
      this.volume = sanitizeVolume(initial.volume);
    }
    this.syncIdleStateForMode();
  }

  public subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  public getPersistedState(): PersistedTimerState {
    return {
      mode: this.mode,
      normalSetSeconds: this.normalSetSeconds,
      repeatWorkSeconds: this.repeatWorkSeconds,
      repeatBreakSeconds: this.repeatBreakSeconds,
      repeatCount: this.repeatCount,
      repeatConfigured: this.repeatConfigured,
      halfNotifyEnabled: this.halfNotifyEnabled,
      volume: this.volume,
    };
  }

  private syncIdleStateForMode(): void {
    this.dialUnit = 'minutes';
    this.accumulatedElapsedMs = 0;
    this.halfNotified = false;
    if (this.mode === 'normal') {
      this.state = this.normalSetSeconds > 0 ? 'normal-set' : 'normal-idle';
    } else {
      if (this.repeatConfigured && this.repeatWorkSeconds >= 1 && this.repeatBreakSeconds >= 1) {
        this.state = 'repeat-ready';
        this.remainingRepeatCount = this.repeatCount;
        this.activeRepeatPhase = 'work';
      } else {
        this.state = 'repeat-init';
        this.repeatWorkSeconds = 0;
        this.repeatBreakSeconds = 0;
        this.repeatCount = 1;
        this.repeatConfigured = false;
      }
    }
  }

  public canSwitchMode(): boolean {
    return (
      this.state === 'normal-idle' ||
      this.state === 'normal-set' ||
      this.state === 'repeat-init' ||
      this.state === 'repeat-ready'
    );
  }

  public pressMode(): boolean {
    if (!this.canSwitchMode()) {
      return false;
    }
    this.mode = this.mode === 'normal' ? 'repeat' : 'normal';
    this.syncIdleStateForMode();
    this.emit({ type: 'button-beep' });
    return true;
  }

  public pressHalfNotify(): boolean {
    this.halfNotifyEnabled = !this.halfNotifyEnabled;
    this.emit({ type: 'button-beep' });
    return this.halfNotifyEnabled;
  }

  public setVolume(next: VolumeLevel): void {
    if (this.volume === next) return;
    this.volume = next;
    if (next !== 'mute') {
      this.emit({ type: 'volume-sample', volume: next });
    }
  }

  public cycleVolume(): VolumeLevel {
    const order: VolumeLevel[] = ['high', 'low', 'mute'];
    const idx = order.indexOf(this.volume);
    const next = order[(idx + 1) % order.length];
    this.setVolume(next);
    return next;
  }

  public canAdjust(): boolean {
    return (
      this.state === 'normal-idle' ||
      this.state === 'normal-set' ||
      this.state === 'repeat-init' ||
      this.state === 'repeat-set-work' ||
      this.state === 'repeat-set-break' ||
      this.state === 'repeat-set-count'
    );
  }

  private canSelectTimeUnit(): boolean {
    return (
      this.state === 'normal-idle' ||
      this.state === 'normal-set' ||
      this.state === 'repeat-init' ||
      this.state === 'repeat-set-work' ||
      this.state === 'repeat-set-break'
    );
  }

  /**
   * 設定中の位を直接指定する（「分」または「秒」）
   */
  public setDialUnit(unit: DialUnit): boolean {
    if (!this.canSelectTimeUnit()) {
      return false;
    }
    if (this.dialUnit === unit) {
      return false;
    }
    this.dialUnit = unit;
    this.emit({ type: 'button-beep' });
    return true;
  }

  /**
   * 設定中の位を「分」⇄「秒」でトグル切替する
   */
  public pressDialPush(): boolean {
    if (!this.canSelectTimeUnit()) {
      return false;
    }
    this.dialUnit = this.dialUnit === 'seconds' ? 'minutes' : 'seconds';
    this.emit({ type: 'button-beep' });
    return true;
  }

  /**
   * 4ボタン (+10, -10, +1, -1) による時間・リピート数の増減操作
   * - 分選択中: 分の位を delta 分増減 (0..199分でクランプ、秒は維持)
   * - 秒選択中: 秒を delta 秒増減 (0..199分59秒でクランプ、分へ繰り上がり/繰り下がり)
   * - リピート数設定中: リピート数を delta 回増減 (1..99回でクランプ)
   */
  public adjustByDelta(delta: number): boolean {
    if (delta === 0 || !this.canAdjust()) return false;
    const d = Math.trunc(delta);

    const applyTimeDelta = (current: number): number => {
      if (this.dialUnit === 'minutes') {
        const mins = Math.floor(current / 60);
        const secs = current % 60;
        const nextMins = Math.max(0, Math.min(199, mins + d));
        return nextMins * 60 + secs;
      }
      return Math.max(0, Math.min(MAX_COUNTDOWN_SECONDS, current + d));
    };

    if (this.state === 'normal-idle' || this.state === 'normal-set') {
      const next = applyTimeDelta(this.normalSetSeconds);
      if (next === this.normalSetSeconds) return false;
      this.normalSetSeconds = next;
      this.state = this.normalSetSeconds > 0 ? 'normal-set' : 'normal-idle';
      this.emit({ type: 'button-beep' });
      return true;
    }

    if (this.state === 'repeat-init' || this.state === 'repeat-set-work') {
      const next = applyTimeDelta(this.repeatWorkSeconds);
      if (next === this.repeatWorkSeconds && this.state === 'repeat-set-work') return false;
      if (next === 0 && this.state === 'repeat-init') return false;
      this.repeatWorkSeconds = next;
      this.repeatConfigured = false;
      this.state = 'repeat-set-work';
      this.emit({ type: 'button-beep' });
      return true;
    }

    if (this.state === 'repeat-set-break') {
      const next = applyTimeDelta(this.repeatBreakSeconds);
      if (next === this.repeatBreakSeconds) return false;
      this.repeatBreakSeconds = next;
      this.emit({ type: 'button-beep' });
      return true;
    }

    if (this.state === 'repeat-set-count') {
      const next = Math.max(MIN_REPEAT_COUNT, Math.min(MAX_REPEAT_COUNT, this.repeatCount + d));
      if (next === this.repeatCount) return false;
      this.repeatCount = next;
      this.emit({ type: 'button-beep' });
      return true;
    }

    return false;
  }

  /**
   * ステップ操作（ホイール・キーボード矢印用。1ステップ＝現在単位の +1 / -1）
   */
  public rotateDial(steps: number): boolean {
    if (steps === 0) return false;
    return this.adjustByDelta(Math.trunc(steps));
  }

  /**
   * デスクトップ補助：通常モードの時間を直接設定（プリセットや数値入力用）
   */
  public setNormalTimeDirectly(seconds: number): boolean {
    if (this.state !== 'normal-idle' && this.state !== 'normal-set') {
      return false;
    }
    this.normalSetSeconds = sanitizeCountdownSeconds(seconds);
    this.state = this.normalSetSeconds > 0 ? 'normal-set' : 'normal-idle';
    this.emit({ type: 'button-beep' });
    return true;
  }

  /**
   * デスクトップ補助：リピートモードのプリセット（例: ポモドーロ 25分/5分×4回）を一括適用
   */
  public applyRepeatPreset(workSeconds: number, breakSeconds: number, count: number): boolean {
    if (!this.canSwitchMode()) {
      return false;
    }
    const w = sanitizeCountdownSeconds(workSeconds);
    const b = sanitizeCountdownSeconds(breakSeconds);
    const c = sanitizeRepeatCount(count);
    if (w < 1 || b < 1) return false;

    this.mode = 'repeat';
    this.repeatWorkSeconds = w;
    this.repeatBreakSeconds = b;
    this.repeatCount = c;
    this.repeatConfigured = true;
    this.syncIdleStateForMode();
    this.emit({ type: 'button-beep' });
    return true;
  }

  /**
   * スタート / ストップ（決定）ボタン押下
   */
  public pressStartStop(): boolean {
    const now = this.clock.now();

    switch (this.state) {
      // --- 通常モード ---
      case 'normal-idle': {
        // 00M00S からスタート → カウントアップ開始
        this.state = 'normal-countup-run';
        this.runStartAtMs = now;
        this.accumulatedElapsedMs = 0;
        this.phaseTotalMs = MAX_COUNTUP_SECONDS * 1000;
        this.halfNotified = false;
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-set': {
        // 設定時間からカウントダウン開始
        this.state = 'normal-countdown-run';
        this.runStartAtMs = now;
        this.accumulatedElapsedMs = 0;
        this.phaseTotalMs = this.normalSetSeconds * 1000;
        this.halfNotified = false;
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-countdown-run': {
        this.accumulatedElapsedMs += Math.max(0, now - this.runStartAtMs);
        this.state = 'normal-countdown-pause';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-countdown-pause': {
        this.runStartAtMs = now;
        this.state = 'normal-countdown-run';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-countup-run': {
        this.accumulatedElapsedMs += Math.max(0, now - this.runStartAtMs);
        this.state = 'normal-countup-pause';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-countup-pause': {
        this.runStartAtMs = now;
        this.state = 'normal-countup-run';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-alarm-cd': {
        this.emit({ type: 'alarm-stop' });
        this.state = 'normal-set';
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        return true;
      }

      case 'normal-alarm-cu': {
        this.emit({ type: 'alarm-stop' });
        this.state = 'normal-idle';
        this.normalSetSeconds = 0;
        this.accumulatedElapsedMs = 0;
        return true;
      }

      // --- リピートモード ---
      case 'repeat-init': {
        // 作業時間が 00M00S のままでは開始・決定不可
        return false;
      }

      case 'repeat-set-work': {
        if (this.repeatWorkSeconds < 1) {
          return false;
        }
        this.state = 'repeat-set-break';
        this.dialUnit = 'minutes';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-set-break': {
        if (this.repeatBreakSeconds < 1) {
          return false;
        }
        this.state = 'repeat-set-count';
        if (this.repeatCount < MIN_REPEAT_COUNT) {
          this.repeatCount = MIN_REPEAT_COUNT;
        }
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-set-count': {
        this.repeatConfigured = true;
        this.remainingRepeatCount = this.repeatCount;
        this.activeRepeatPhase = 'work';
        this.state = 'repeat-ready';
        this.dialUnit = 'minutes';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-ready': {
        this.remainingRepeatCount = this.repeatCount;
        this.startRepeatPhase('work', now);
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-work-run':
      case 'repeat-break-run': {
        this.accumulatedElapsedMs += Math.max(0, now - this.runStartAtMs);
        this.state = 'repeat-pause';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-pause': {
        this.runStartAtMs = now;
        this.state = this.activeRepeatPhase === 'work' ? 'repeat-work-run' : 'repeat-break-run';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-phase-alarm': {
        // 切替アラーム中に押下された場合はアラームを止めて即座に次フェーズを開始
        this.emit({ type: 'alarm-stop' });
        this.advanceAfterPhaseAlarm(now);
        return true;
      }

      case 'repeat-done-alarm': {
        this.emit({ type: 'alarm-stop' });
        this.state = 'repeat-ready';
        this.remainingRepeatCount = this.repeatCount;
        this.activeRepeatPhase = 'work';
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        return true;
      }
    }
  }

  /**
   * リセットボタン短押し
   * - 通常モード: カウントダウン計測中・一時停止中・完了アラーム中は設定時間の最初（待機画面）へ戻る。
   *   待機画面（時間設定済み）では設定時間を保持したまま維持する（00M00S へのクリアはオールリセットのみ）。
   *   カウントアップ計測中・一時停止中・上限アラーム中は初期画面 (00M00S) へ戻る。
   * - リピートモード: 1つ前の操作画面に戻る（計測中・一時停止中・アラーム中は設定確定画面へ戻る）
   */
  public pressReset(): boolean {
    switch (this.state) {
      case 'normal-countup-run':
      case 'normal-countup-pause': {
        this.normalSetSeconds = 0;
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.dialUnit = 'minutes';
        this.state = 'normal-idle';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-set': {
        return false;
      }

      case 'normal-countdown-run':
      case 'normal-countdown-pause': {
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.dialUnit = 'minutes';
        this.state = this.normalSetSeconds > 0 ? 'normal-set' : 'normal-idle';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-alarm-cd': {
        this.emit({ type: 'alarm-stop' });
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.dialUnit = 'minutes';
        this.state = this.normalSetSeconds > 0 ? 'normal-set' : 'normal-idle';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'normal-alarm-cu': {
        this.emit({ type: 'alarm-stop' });
        this.normalSetSeconds = 0;
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.dialUnit = 'minutes';
        this.state = 'normal-idle';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-set-work': {
        this.repeatWorkSeconds = 0;
        this.dialUnit = 'minutes';
        this.state = 'repeat-init';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-set-break': {
        this.repeatBreakSeconds = 0;
        this.dialUnit = 'minutes';
        this.state = 'repeat-set-work';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-set-count': {
        this.repeatCount = 1;
        this.dialUnit = 'minutes';
        this.state = 'repeat-set-break';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-ready': {
        // 一つ前の操作画面（リピート数設定画面）に戻る
        this.repeatConfigured = false;
        this.state = 'repeat-set-count';
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-work-run':
      case 'repeat-break-run':
      case 'repeat-pause': {
        // 計測中・一時停止中 → 計測直前の設定確定画面に戻る
        this.state = 'repeat-ready';
        this.remainingRepeatCount = this.repeatCount;
        this.activeRepeatPhase = 'work';
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.emit({ type: 'button-beep' });
        return true;
      }

      case 'repeat-phase-alarm':
      case 'repeat-done-alarm': {
        this.emit({ type: 'alarm-stop' });
        this.state = 'repeat-ready';
        this.remainingRepeatCount = this.repeatCount;
        this.activeRepeatPhase = 'work';
        this.accumulatedElapsedMs = 0;
        this.halfNotified = false;
        this.emit({ type: 'button-beep' });
        return true;
      }

      default:
        return false;
    }
  }

  /**
   * リセットボタン長押し（オールリセット）
   * - リピートモードのどこからでも初期画面（作業時間 00M00S）に戻る
   * - 通常モードでは通常の初期画面へリセット
   */
  public pressAllReset(): boolean {
    if (this.mode === 'normal') {
      if (this.state === 'normal-alarm-cd' || this.state === 'normal-alarm-cu') {
        this.emit({ type: 'alarm-stop' });
      }
      this.normalSetSeconds = 0;
      this.accumulatedElapsedMs = 0;
      this.halfNotified = false;
      this.dialUnit = 'minutes';
      this.state = 'normal-idle';
      this.emit({ type: 'button-beep' });
      return true;
    }

    if (this.state === 'repeat-phase-alarm' || this.state === 'repeat-done-alarm') {
      this.emit({ type: 'alarm-stop' });
    }
    this.repeatWorkSeconds = 0;
    this.repeatBreakSeconds = 0;
    this.repeatCount = 1;
    this.repeatConfigured = false;
    this.remainingRepeatCount = 1;
    this.activeRepeatPhase = 'work';
    this.accumulatedElapsedMs = 0;
    this.halfNotified = false;
    this.dialUnit = 'minutes';
    this.state = 'repeat-init';
    this.emit({ type: 'button-beep' });
    return true;
  }

  private startRepeatPhase(phase: RepeatPhase, now: number): void {
    this.activeRepeatPhase = phase;
    this.runStartAtMs = now;
    this.accumulatedElapsedMs = 0;
    this.halfNotified = false;
    this.phaseTotalMs =
      (phase === 'work' ? this.repeatWorkSeconds : this.repeatBreakSeconds) * 1000;
    this.state = phase === 'work' ? 'repeat-work-run' : 'repeat-break-run';
  }

  private advanceAfterPhaseAlarm(now: number): void {
    if (this.nextRepeatPhaseAfterAlarm === 'work') {
      // 休憩が終わって次の作業時間へ進むときに残りリピート数を1減算
      this.remainingRepeatCount = Math.max(1, this.remainingRepeatCount - 1);
    }
    this.startRepeatPhase(this.nextRepeatPhaseAfterAlarm, now);
  }

  /**
   * 周期ティック更新（requestAnimationFrame や setInterval から呼び出す）
   * 単調クロックとの差分によりドリフトゼロで状態遷移・イベント発火を行う。
   */
  public tick(): void {
    const now = this.clock.now();

    switch (this.state) {
      case 'normal-countdown-run': {
        const elapsed = this.getCurrentElapsedMs(now);
        const remaining = Math.max(0, this.phaseTotalMs - elapsed);

        this.checkHalfNotify(remaining, 'normal');

        if (remaining <= 0) {
          this.state = 'normal-alarm-cd';
          this.alarmStartAtMs = now;
          this.alarmDurationMs = ALARM_COMPLETE_MS;
          this.emit({
            type: 'alarm-start',
            kind: 'complete',
            durationMs: ALARM_COMPLETE_MS,
            title: 'タイマー完了',
            body: '設定したカウントダウンが終了しました。',
          });
        }
        break;
      }

      case 'normal-countup-run': {
        const elapsed = this.getCurrentElapsedMs(now);
        const maxMs = MAX_COUNTUP_SECONDS * 1000;
        if (elapsed >= maxMs) {
          this.accumulatedElapsedMs = maxMs;
          this.state = 'normal-alarm-cu';
          this.alarmStartAtMs = now;
          this.alarmDurationMs = ALARM_COMPLETE_MS;
          this.emit({
            type: 'alarm-start',
            kind: 'complete',
            durationMs: ALARM_COMPLETE_MS,
            title: 'カウントアップ上限到達',
            body: '最大計測時間（199分59秒）に達しました。',
          });
        }
        break;
      }

      case 'normal-alarm-cd': {
        if (now - this.alarmStartAtMs >= this.alarmDurationMs) {
          this.emit({ type: 'alarm-stop' });
          this.state = 'normal-set';
          this.accumulatedElapsedMs = 0;
          this.halfNotified = false;
        }
        break;
      }

      case 'normal-alarm-cu': {
        if (now - this.alarmStartAtMs >= this.alarmDurationMs) {
          this.emit({ type: 'alarm-stop' });
          this.state = 'normal-idle';
          this.normalSetSeconds = 0;
          this.accumulatedElapsedMs = 0;
        }
        break;
      }

      case 'repeat-work-run': {
        const elapsed = this.getCurrentElapsedMs(now);
        const remaining = Math.max(0, this.phaseTotalMs - elapsed);

        this.checkHalfNotify(remaining, 'work');

        if (remaining <= 0) {
          if (this.remainingRepeatCount <= 1) {
            // 最後の作業時間で全リピート完了（実機仕様）
            this.state = 'repeat-done-alarm';
            this.alarmStartAtMs = now;
            this.alarmDurationMs = ALARM_COMPLETE_MS;
            this.emit({
              type: 'alarm-start',
              kind: 'complete',
              durationMs: ALARM_COMPLETE_MS,
              title: 'リピート計測完了',
              body: `すべての作業（${this.repeatCount}回）が完了しました。`,
            });
          } else {
            // 作業 → 休憩へ切り替わり（約3秒アラーム）
            this.state = 'repeat-phase-alarm';
            this.nextRepeatPhaseAfterAlarm = 'break';
            this.alarmStartAtMs = now;
            this.alarmDurationMs = ALARM_PHASE_SWITCH_MS;
            this.emit({
              type: 'alarm-start',
              kind: 'phase-switch',
              durationMs: ALARM_PHASE_SWITCH_MS,
              title: '作業時間終了 → 休憩時間へ',
              body: `休憩時間に切り替わります（残り作業 ${this.remainingRepeatCount - 1} 回）。`,
            });
          }
        }
        break;
      }

      case 'repeat-break-run': {
        const elapsed = this.getCurrentElapsedMs(now);
        const remaining = Math.max(0, this.phaseTotalMs - elapsed);

        this.checkHalfNotify(remaining, 'break');

        if (remaining <= 0) {
          // 休憩 → 次の作業時間へ切り替わり（約3秒アラーム）
          this.state = 'repeat-phase-alarm';
          this.nextRepeatPhaseAfterAlarm = 'work';
          this.alarmStartAtMs = now;
          this.alarmDurationMs = ALARM_PHASE_SWITCH_MS;
          this.emit({
            type: 'alarm-start',
            kind: 'phase-switch',
            durationMs: ALARM_PHASE_SWITCH_MS,
            title: '休憩時間終了 → 作業時間へ',
            body: `次の作業時間が始まります（残り作業 ${this.remainingRepeatCount - 1} 回）。`,
          });
        }
        break;
      }

      case 'repeat-phase-alarm': {
        if (now - this.alarmStartAtMs >= this.alarmDurationMs) {
          this.emit({ type: 'alarm-stop' });
          this.advanceAfterPhaseAlarm(now);
        }
        break;
      }

      case 'repeat-done-alarm': {
        if (now - this.alarmStartAtMs >= this.alarmDurationMs) {
          this.emit({ type: 'alarm-stop' });
          this.state = 'repeat-ready';
          this.remainingRepeatCount = this.repeatCount;
          this.activeRepeatPhase = 'work';
          this.accumulatedElapsedMs = 0;
          this.halfNotified = false;
        }
        break;
      }

      default:
        break;
    }
  }

  private getCurrentElapsedMs(now: number): number {
    return this.accumulatedElapsedMs + Math.max(0, now - this.runStartAtMs);
  }

  private checkHalfNotify(remainingMs: number, phase: 'normal' | RepeatPhase): void {
    if (this.halfNotified || this.phaseTotalMs <= 0) return;
    if (remainingMs <= this.phaseTotalMs / 2) {
      this.halfNotified = true;
      // 実機仕様：消音時は計測半分通知は自動で無効
      if (this.halfNotifyEnabled && this.volume !== 'mute') {
        this.emit({ type: 'half-notify', phase });
      }
    }
  }

  public getSnapshot(): TimerSnapshot {
    const now = this.clock.now();
    let displayTotalSeconds = 0;
    let litBars = 0;
    let barProgress = 0;
    let remainingMsOut = 0;
    let elapsedMsOut = 0;
    let totalMsOut = 0;
    let barDirection: 'countdown' | 'countup' = 'countdown';
    let activeDialUnit: DialUnit | null = null;
    let blinkTime = false;
    let blinkRepeatCount = false;
    let repeatIcon: RepeatPhase | null = null;
    let displayRepeatCount: number | null = null;
    let isRunning = false;
    let isAlarming = false;
    let statusLabel = '';

    switch (this.state) {
      case 'normal-idle': {
        displayTotalSeconds = 0;
        litBars = 0;
        barProgress = 0;
        activeDialUnit = this.dialUnit;
        statusLabel = '通常計測：待機（スタートでカウントアップ / 右ボタンで時間設定）';
        break;
      }

      case 'normal-set': {
        displayTotalSeconds = this.normalSetSeconds;
        litBars = TOTAL_BARS;
        barProgress = 1;
        totalMsOut = this.normalSetSeconds * 1000;
        remainingMsOut = totalMsOut;
        activeDialUnit = this.dialUnit;
        statusLabel = '通常計測：カウントダウン待機';
        break;
      }

      case 'normal-countdown-run': {
        const remainingMs = Math.max(0, this.phaseTotalMs - this.getCurrentElapsedMs(now));
        displayTotalSeconds = Math.ceil(remainingMs / 1000);
        litBars = computeCountdownBars(remainingMs, this.phaseTotalMs);
        barProgress = computeCountdownProgress(remainingMs, this.phaseTotalMs);
        remainingMsOut = remainingMs;
        totalMsOut = this.phaseTotalMs;
        isRunning = true;
        statusLabel = '通常計測：カウントダウン中';
        break;
      }

      case 'normal-countdown-pause': {
        const remainingMs = Math.max(0, this.phaseTotalMs - this.accumulatedElapsedMs);
        displayTotalSeconds = Math.ceil(remainingMs / 1000);
        litBars = computeCountdownBars(remainingMs, this.phaseTotalMs);
        barProgress = computeCountdownProgress(remainingMs, this.phaseTotalMs);
        remainingMsOut = remainingMs;
        totalMsOut = this.phaseTotalMs;
        statusLabel = '通常計測：一時停止中';
        break;
      }

      case 'normal-countup-run': {
        const maxMs = MAX_COUNTUP_SECONDS * 1000;
        const elapsedMs = Math.min(maxMs, this.getCurrentElapsedMs(now));
        displayTotalSeconds = Math.floor(elapsedMs / 1000);
        litBars = computeCountupBars(elapsedMs);
        barProgress = computeCountupProgress(elapsedMs);
        elapsedMsOut = elapsedMs;
        totalMsOut = maxMs;
        barDirection = 'countup';
        isRunning = true;
        statusLabel = '通常計測：カウントアップ中';
        break;
      }

      case 'normal-countup-pause': {
        const maxMs = MAX_COUNTUP_SECONDS * 1000;
        const elapsedMs = Math.min(maxMs, this.accumulatedElapsedMs);
        displayTotalSeconds = Math.floor(elapsedMs / 1000);
        litBars = computeCountupBars(elapsedMs);
        barProgress = computeCountupProgress(elapsedMs);
        elapsedMsOut = elapsedMs;
        totalMsOut = maxMs;
        barDirection = 'countup';
        statusLabel = '通常計測：カウントアップ一時停止中';
        break;
      }

      case 'normal-alarm-cd': {
        displayTotalSeconds = 0;
        litBars = 0;
        barProgress = 0;
        totalMsOut = this.phaseTotalMs;
        blinkTime = true;
        isRunning = true;
        isAlarming = true;
        statusLabel = '通常計測：完了アラーム中';
        break;
      }

      case 'normal-alarm-cu': {
        const maxMs = MAX_COUNTUP_SECONDS * 1000;
        displayTotalSeconds = MAX_COUNTUP_SECONDS;
        litBars = TOTAL_BARS;
        barProgress = 1;
        elapsedMsOut = maxMs;
        totalMsOut = maxMs;
        barDirection = 'countup';
        blinkTime = true;
        isRunning = true;
        isAlarming = true;
        statusLabel = '通常計測：カウントアップ上限アラーム中';
        break;
      }

      case 'repeat-init': {
        displayTotalSeconds = 0;
        litBars = 0;
        barProgress = 0;
        repeatIcon = 'work';
        activeDialUnit = this.dialUnit;
        statusLabel = 'リピート計測：作業時間を設定してください';
        break;
      }

      case 'repeat-set-work': {
        displayTotalSeconds = this.repeatWorkSeconds;
        litBars = this.repeatWorkSeconds > 0 ? TOTAL_BARS : 0;
        barProgress = this.repeatWorkSeconds > 0 ? 1 : 0;
        totalMsOut = this.repeatWorkSeconds * 1000;
        remainingMsOut = totalMsOut;
        repeatIcon = 'work';
        activeDialUnit = this.dialUnit;
        blinkTime = true;
        statusLabel = 'リピート計測：作業時間設定中（決定で休憩時間へ）';
        break;
      }

      case 'repeat-set-break': {
        displayTotalSeconds = this.repeatBreakSeconds;
        litBars = this.repeatBreakSeconds > 0 ? TOTAL_BARS : 0;
        barProgress = this.repeatBreakSeconds > 0 ? 1 : 0;
        totalMsOut = this.repeatBreakSeconds * 1000;
        remainingMsOut = totalMsOut;
        repeatIcon = 'break';
        activeDialUnit = this.dialUnit;
        blinkTime = true;
        statusLabel = 'リピート計測：休憩時間設定中（決定でリピート数へ）';
        break;
      }

      case 'repeat-set-count': {
        displayTotalSeconds = this.repeatWorkSeconds;
        litBars = TOTAL_BARS;
        barProgress = 1;
        totalMsOut = this.repeatWorkSeconds * 1000;
        remainingMsOut = totalMsOut;
        repeatIcon = 'work';
        displayRepeatCount = this.repeatCount;
        blinkRepeatCount = true;
        statusLabel = 'リピート計測：リピート数設定中（決定で確定）';
        break;
      }

      case 'repeat-ready': {
        displayTotalSeconds = this.repeatWorkSeconds;
        litBars = TOTAL_BARS;
        barProgress = 1;
        totalMsOut = this.repeatWorkSeconds * 1000;
        remainingMsOut = totalMsOut;
        repeatIcon = 'work';
        displayRepeatCount = this.repeatCount;
        statusLabel = 'リピート計測：待機（スタートで計測開始）';
        break;
      }

      case 'repeat-work-run': {
        const remainingMs = Math.max(0, this.phaseTotalMs - this.getCurrentElapsedMs(now));
        displayTotalSeconds = Math.ceil(remainingMs / 1000);
        litBars = computeCountdownBars(remainingMs, this.phaseTotalMs);
        barProgress = computeCountdownProgress(remainingMs, this.phaseTotalMs);
        remainingMsOut = remainingMs;
        totalMsOut = this.phaseTotalMs;
        repeatIcon = 'work';
        displayRepeatCount = this.remainingRepeatCount;
        isRunning = true;
        statusLabel = `リピート計測：作業中（残り ${this.remainingRepeatCount} 回）`;
        break;
      }

      case 'repeat-break-run': {
        const remainingMs = Math.max(0, this.phaseTotalMs - this.getCurrentElapsedMs(now));
        displayTotalSeconds = Math.ceil(remainingMs / 1000);
        litBars = computeCountdownBars(remainingMs, this.phaseTotalMs);
        barProgress = computeCountdownProgress(remainingMs, this.phaseTotalMs);
        remainingMsOut = remainingMs;
        totalMsOut = this.phaseTotalMs;
        repeatIcon = 'break';
        displayRepeatCount = this.remainingRepeatCount;
        isRunning = true;
        statusLabel = `リピート計測：休憩中（残り作業 ${this.remainingRepeatCount - 1} 回）`;
        break;
      }

      case 'repeat-pause': {
        const remainingMs = Math.max(0, this.phaseTotalMs - this.accumulatedElapsedMs);
        displayTotalSeconds = Math.ceil(remainingMs / 1000);
        litBars = computeCountdownBars(remainingMs, this.phaseTotalMs);
        barProgress = computeCountdownProgress(remainingMs, this.phaseTotalMs);
        remainingMsOut = remainingMs;
        totalMsOut = this.phaseTotalMs;
        repeatIcon = this.activeRepeatPhase;
        displayRepeatCount = this.remainingRepeatCount;
        statusLabel =
          this.activeRepeatPhase === 'work'
            ? 'リピート計測：作業一時停止中'
            : 'リピート計測：休憩一時停止中';
        break;
      }

      case 'repeat-phase-alarm': {
        displayTotalSeconds = 0;
        litBars = 0;
        barProgress = 0;
        totalMsOut = this.phaseTotalMs;
        repeatIcon = this.activeRepeatPhase;
        displayRepeatCount = this.remainingRepeatCount;
        blinkTime = true;
        isRunning = true;
        isAlarming = true;
        statusLabel =
          this.nextRepeatPhaseAfterAlarm === 'break'
            ? 'リピート計測：休憩時間へ切り替わり'
            : 'リピート計測：次の作業時間へ切り替わり';
        break;
      }

      case 'repeat-done-alarm': {
        displayTotalSeconds = 0;
        litBars = 0;
        barProgress = 0;
        totalMsOut = this.phaseTotalMs;
        repeatIcon = 'work';
        displayRepeatCount = 1;
        blinkTime = true;
        isRunning = true;
        isAlarming = true;
        statusLabel = 'リピート計測：全リピート完了アラーム中';
        break;
      }
    }

    const { minutes, seconds } = splitMinutesSeconds(displayTotalSeconds);

    return {
      mode: this.mode,
      state: this.state,
      displayMinutes: minutes,
      displaySeconds: seconds,
      litBars,
      barProgress,
      remainingMs: remainingMsOut,
      elapsedMs: elapsedMsOut,
      totalMs: totalMsOut,
      barDirection,
      activeDialUnit,
      blinkTime,
      blinkRepeatCount,
      repeatIcon,
      displayRepeatCount,
      showHalfNotifyIcon: this.halfNotifyEnabled && this.volume !== 'mute',
      halfNotifyEnabled: this.halfNotifyEnabled,
      showMuteIcon: this.volume === 'mute',
      volume: this.volume,
      canSwitchMode: this.canSwitchMode(),
      canAdjust: this.canAdjust(),
      isRunning,
      isAlarming,
      statusLabel,
    };
  }
}
