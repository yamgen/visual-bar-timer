import { describe, expect, it } from 'vitest';
import {
  computeCountdownBars,
  computeCountdownProgress,
  computeCountupBars,
  computeCountupProgress,
  formatVbtTime,
} from './barMath';
import { TimerEngine } from './timerEngine';
import {
  ALARM_COMPLETE_MS,
  ALARM_PHASE_SWITCH_MS,
  Clock,
  EngineEvent,
  MAX_COUNTDOWN_SECONDS,
  MAX_COUNTUP_SECONDS,
} from './types';

class FakeClock implements Clock {
  public currentMs = 0;
  public now(): number {
    return this.currentMs;
  }
  public advance(ms: number): void {
    this.currentMs += ms;
  }
}

describe('barMath (4色20目盛り計算)', () => {
  it('カウントダウン: 設定時間60分で3分(=5%)ごとに1目盛り減少、ちょうど半分で10目盛り', () => {
    const total = 60 * 60 * 1000; // 60分
    expect(computeCountdownBars(total, total)).toBe(20);
    expect(computeCountdownBars(57 * 60 * 1000 + 1, total)).toBe(20);
    expect(computeCountdownBars(57 * 60 * 1000, total)).toBe(19);
    expect(computeCountdownBars(30 * 60 * 1000, total)).toBe(10); // 青・緑全消灯
    expect(computeCountdownBars(15 * 60 * 1000, total)).toBe(5); // 赤のみ残る
    expect(computeCountdownBars(1000, total)).toBe(1);
    expect(computeCountdownBars(0, total)).toBe(0);
  });

  it('カウントアップ: 10分(600秒)固定で1目盛りずつ増加、上限199分59秒で20目盛り', () => {
    expect(computeCountupBars(0)).toBe(0);
    expect(computeCountupBars(599_000)).toBe(0);
    expect(computeCountupBars(600_000)).toBe(1);
    expect(computeCountupBars(100 * 60 * 1000)).toBe(10);
    expect(computeCountupBars(190 * 60 * 1000)).toBe(19);
    expect(computeCountupBars(MAX_COUNTUP_SECONDS * 1000)).toBe(20);
  });

  it('VBT20形式の時間フォーマット', () => {
    expect(formatVbtTime(0)).toBe('00M00S');
    expect(formatVbtTime(60 * 60)).toBe('60M00S');
    expect(formatVbtTime(MAX_COUNTDOWN_SECONDS)).toBe('199M59S');
    expect(formatVbtTime(MAX_COUNTUP_SECONDS)).toBe('199M59S');
  });

  it('なめらかバー進捗率 (0.0..1.0): カウントダウンとカウントアップの連続計算', () => {
    expect(computeCountdownProgress(10_000, 10_000)).toBe(1);
    expect(computeCountdownProgress(7_500, 10_000)).toBeCloseTo(0.75, 5);
    expect(computeCountdownProgress(5_000, 10_000)).toBeCloseTo(0.5, 5);
    expect(computeCountdownProgress(250, 10_000)).toBeCloseTo(0.025, 5);
    expect(computeCountdownProgress(0, 10_000)).toBe(0);
    expect(computeCountdownProgress(5_000, 0)).toBe(0);

    expect(computeCountupProgress(0)).toBe(0);
    expect(computeCountupProgress((MAX_COUNTUP_SECONDS * 1000) / 2)).toBeCloseTo(0.5, 5);
    expect(computeCountupProgress(MAX_COUNTUP_SECONDS * 1000)).toBe(1);
  });
});

describe('TimerEngine - 通常計測モード', () => {
  it('縦4ボタン (+10/-10/+1/-1): 分選択(デフォルト)と秒選択・クランプ・繰り上がり/繰り下がり', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);

    expect(engine.getSnapshot().activeDialUnit).toBe('minutes');
    expect(engine.getSnapshot().litBars).toBe(0);

    // 00M00S で -10 や -1 を押しても 00M00S のままクランプ
    expect(engine.adjustByDelta(-10)).toBe(false);
    expect(engine.getSnapshot().displayMinutes).toBe(0);

    // +10×2、+1×5 → 25M00S
    engine.adjustByDelta(10);
    engine.adjustByDelta(10);
    engine.adjustByDelta(1);
    engine.adjustByDelta(1);
    engine.adjustByDelta(1);
    engine.adjustByDelta(1);
    engine.adjustByDelta(1);
    expect(engine.getSnapshot().displayMinutes).toBe(25);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(20);

    // -10 → 15M00S, -1 → 14M00S
    engine.adjustByDelta(-10);
    engine.adjustByDelta(-1);
    expect(engine.getSnapshot().displayMinutes).toBe(14);

    // 秒へ切替して -10 → 13M50S（繰り下がり）、+10 → 14M00S（繰り上がり）
    engine.setDialUnit('seconds');
    expect(engine.getSnapshot().activeDialUnit).toBe('seconds');
    engine.adjustByDelta(-10);
    expect(engine.getSnapshot().displayMinutes).toBe(13);
    expect(engine.getSnapshot().displaySeconds).toBe(50);

    engine.adjustByDelta(10);
    expect(engine.getSnapshot().displayMinutes).toBe(14);
    expect(engine.getSnapshot().displaySeconds).toBe(0);

    // +1秒単位の微調整
    engine.adjustByDelta(1);
    expect(engine.getSnapshot().displaySeconds).toBe(1);

    // 上限199分クランプ
    engine.setDialUnit('minutes');
    for (let i = 0; i < 20; i++) {
      engine.adjustByDelta(10);
    }
    expect(engine.getSnapshot().displayMinutes).toBe(199);
    expect(engine.getSnapshot().displaySeconds).toBe(1);
  });

  it('カウントダウン計測・一時停止・計測半分通知・10秒完了アラーム・直前設定画面への復帰', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high', halfNotifyEnabled: true }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // デフォルトは分選択 → +1 で 1分 (60秒) 設定
    engine.adjustByDelta(1);
    expect(engine.getSnapshot().displayMinutes).toBe(1);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(20);

    // スタート
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countdown-run');
    expect(engine.canSwitchMode()).toBe(false);
    expect(engine.getSnapshot().canAdjust).toBe(false);

    // 20秒経過 → 残り40秒
    clock.advance(20_000);
    engine.tick();
    expect(engine.getSnapshot().displaySeconds).toBe(40);
    expect(events.some((e) => e.type === 'half-notify')).toBe(false);

    // 一時停止して100秒放置しても残り時間は進まない
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countdown-pause');
    clock.advance(100_000);
    engine.tick();
    expect(engine.getSnapshot().displaySeconds).toBe(40);

    // 再開してさらに10秒経過（合計30秒経過＝残り半分）→ 計測半分通知発火 & 目盛り10個
    engine.pressStartStop();
    clock.advance(10_000);
    engine.tick();
    expect(engine.getSnapshot().displaySeconds).toBe(30);
    expect(engine.getSnapshot().litBars).toBe(10);
    expect(events.filter((e) => e.type === 'half-notify')).toHaveLength(1);

    // 残り30秒経過 → 完了アラーム（約10秒）
    clock.advance(30_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-alarm-cd');
    expect(engine.getSnapshot().blinkTime).toBe(true);
    expect(engine.getSnapshot().litBars).toBe(0);
    const alarmStart = events.find((e) => e.type === 'alarm-start');
    expect(alarmStart).toMatchObject({ type: 'alarm-start', kind: 'complete', durationMs: ALARM_COMPLETE_MS });

    // 10秒放置 → 直前の設定画面 (01M00S) へ復帰
    clock.advance(ALARM_COMPLETE_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.getSnapshot().displayMinutes).toBe(1);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(20);
  });

  it('消音時は計測半分通知が自動無効になる', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'mute', halfNotifyEnabled: true }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    expect(engine.getSnapshot().showMuteIcon).toBe(true);
    expect(engine.getSnapshot().showHalfNotifyIcon).toBe(false);

    engine.setDialUnit('seconds');
    engine.adjustByDelta(10);
    engine.adjustByDelta(10); // 20秒
    engine.pressStartStop();
    clock.advance(10_000);
    engine.tick();
    expect(events.some((e) => e.type === 'half-notify')).toBe(false);
  });

  it('カウントアップ: 00M00Sからスタート、約10分で1目盛り増加、199M59S到達でアラーム→初期画面復帰', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);

    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countup-run');
    expect(engine.getSnapshot().barDirection).toBe('countup');
    expect(engine.getSnapshot().litBars).toBe(0);

    clock.advance(10 * 60 * 1000); // 10分経過
    engine.tick();
    expect(engine.getSnapshot().displayMinutes).toBe(10);
    expect(engine.getSnapshot().litBars).toBe(1);

    // 上限 199分59秒 到達
    clock.advance((MAX_COUNTUP_SECONDS - 600) * 1000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-alarm-cu');
    expect(engine.getSnapshot().displayMinutes).toBe(199);
    expect(engine.getSnapshot().displaySeconds).toBe(59);
    expect(engine.getSnapshot().litBars).toBe(20);

    // スタート/ストップでアラーム停止 → 初期画面 00M00S へ戻る
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
  });

  it('カウントダウン一時停止中のリセットで00M00Sではなく元の設定時間に戻り、待機画面の短押しでは保持・オールリセットでのみ00M00Sに戻る', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high', halfNotifyEnabled: true }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // 5分 (300秒) 設定してスタート → 3分経過（計測半分通知発火済み）→ 一時停止
    engine.setNormalTimeDirectly(5 * 60);
    engine.pressStartStop();
    clock.advance(180_000);
    engine.tick();
    expect(engine.getSnapshot().displayMinutes).toBe(2);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(events.filter((e) => e.type === 'half-notify')).toHaveLength(1);

    engine.pressStartStop(); // 一時停止
    expect(engine.getSnapshot().state).toBe('normal-countdown-pause');

    // リセット（短押し）→ 元の設定時間 (05M00S) に戻る
    expect(engine.pressReset()).toBe(true);
    const afterReset = engine.getSnapshot();
    expect(afterReset.state).toBe('normal-set');
    expect(afterReset.displayMinutes).toBe(5);
    expect(afterReset.displaySeconds).toBe(0);
    expect(afterReset.litBars).toBe(20);
    expect(afterReset.barProgress).toBe(1);
    expect(afterReset.remainingMs).toBe(5 * 60 * 1000);

    // 待機画面 (normal-set) でさらに短押しリセットしても設定時間 (05M00S) を保持する
    expect(engine.pressReset()).toBe(false);
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.getSnapshot().displayMinutes).toBe(5);
    expect(engine.getSnapshot().displaySeconds).toBe(0);

    // そのまま再スタートすると最初からカウントダウンされ、半分通知も再発火する
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countdown-run');
    clock.advance(150_000);
    engine.tick();
    expect(engine.getSnapshot().displayMinutes).toBe(2);
    expect(engine.getSnapshot().displaySeconds).toBe(30);
    expect(events.filter((e) => e.type === 'half-notify')).toHaveLength(2);

    // 一時停止 → オールリセット（長押し）→ 一気に 00M00S へ戻る
    engine.pressStartStop();
    expect(engine.pressAllReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(0);

    // 待機画面 (normal-set) からの 00M00S クリアはオールリセット（長押し / Shift+R）で行う
    engine.setNormalTimeDirectly(3 * 60);
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.pressReset()).toBe(false);
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.getSnapshot().displayMinutes).toBe(3);
    expect(engine.pressAllReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
  });

  it('カウントダウン完了アラーム中・自動終了後のリセットでも元の設定時間を保持してカウントダウン再開でき、カウントアップ一時停止中のリセットは00M00Sに戻る', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high' }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // カウントダウン完了アラーム中にリセット → 元の設定時間 (01M00S) へ戻る
    engine.setNormalTimeDirectly(60);
    engine.pressStartStop();
    clock.advance(60_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-alarm-cd');

    expect(engine.pressReset()).toBe(true);
    expect(events.some((e) => e.type === 'alarm-stop')).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.getSnapshot().displayMinutes).toBe(1);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(20);

    // 完了後に停止を押さず10秒経過して自動復帰したあと短押しリセットしても 01M00S を保持し、スタートでカウントダウンになる
    engine.pressStartStop();
    clock.advance(60_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-alarm-cd');
    clock.advance(ALARM_COMPLETE_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-set');

    expect(engine.pressReset()).toBe(false);
    expect(engine.getSnapshot().state).toBe('normal-set');
    expect(engine.getSnapshot().displayMinutes).toBe(1);
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countdown-run');

    // オールリセットで 00M00S へクリアしてカウントアップ開始 → 一時停止 → リセットで 00M00S へ戻る
    engine.pressAllReset();
    expect(engine.getSnapshot().state).toBe('normal-idle');
    engine.pressStartStop();
    clock.advance(25_000);
    engine.tick();
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countup-pause');

    expect(engine.pressReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
  });

  it('計測中（一時停止前）でも直接リセットでカウントダウンは元の設定時間へ、カウントアップは00M00Sへ戻る', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high', halfNotifyEnabled: true }, clock);

    // 通常カウントダウン計測中に直接リセット → 元の設定時間 (10M00S) で停止状態に戻る
    engine.setNormalTimeDirectly(10 * 60);
    engine.pressStartStop();
    clock.advance(120_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-countdown-run');
    expect(engine.getSnapshot().displayMinutes).toBe(8);

    expect(engine.pressReset()).toBe(true);
    const snap = engine.getSnapshot();
    expect(snap.state).toBe('normal-set');
    expect(snap.isRunning).toBe(false);
    expect(snap.displayMinutes).toBe(10);
    expect(snap.displaySeconds).toBe(0);
    expect(snap.litBars).toBe(20);
    expect(snap.barProgress).toBe(1);

    // 通常カウントダウン計測中に直接オールリセット → 00M00S に戻る
    engine.pressStartStop();
    clock.advance(30_000);
    engine.tick();
    expect(engine.pressAllReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displayMinutes).toBe(0);

    // カウントアップ計測中に直接リセット → 00M00S に戻る
    engine.pressStartStop();
    clock.advance(45_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('normal-countup-run');
    expect(engine.pressReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('normal-idle');
    expect(engine.getSnapshot().displaySeconds).toBe(0);
  });
});

describe('TimerEngine - リピート計測モード', () => {
  it('作業N回・休憩N-1回のサイクル（3回設定なら 作業→休憩→作業→休憩→作業→完了）と3秒/10秒アラーム', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high' }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // リピートモードへ切替
    engine.pressMode();
    expect(engine.getSnapshot().state).toBe('repeat-init');
    expect(engine.getSnapshot().repeatIcon).toBe('work');

    // 作業時間: 20秒設定（秒選択→+10×2）
    engine.setDialUnit('seconds');
    engine.adjustByDelta(10);
    engine.adjustByDelta(10);
    expect(engine.getSnapshot().state).toBe('repeat-set-work');
    expect(engine.getSnapshot().blinkTime).toBe(true);
    expect(engine.canSwitchMode()).toBe(false);
    engine.pressStartStop(); // 決定

    // 休憩時間: 10秒設定
    expect(engine.getSnapshot().state).toBe('repeat-set-break');
    expect(engine.getSnapshot().repeatIcon).toBe('break');
    engine.setDialUnit('seconds');
    engine.adjustByDelta(10);
    engine.pressStartStop(); // 決定

    // リピート数: 初期01 → +10→11 → -10→01 → +1×2→03
    expect(engine.getSnapshot().state).toBe('repeat-set-count');
    expect(engine.getSnapshot().displayRepeatCount).toBe(1);
    expect(engine.getSnapshot().blinkRepeatCount).toBe(true);
    engine.adjustByDelta(10);
    expect(engine.getSnapshot().displayRepeatCount).toBe(11);
    engine.adjustByDelta(-10);
    expect(engine.getSnapshot().displayRepeatCount).toBe(1);
    engine.adjustByDelta(1);
    engine.adjustByDelta(1);
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);
    engine.pressStartStop(); // 決定

    // 待機画面
    expect(engine.getSnapshot().state).toBe('repeat-ready');
    expect(engine.getSnapshot().blinkRepeatCount).toBe(false);
    expect(engine.canSwitchMode()).toBe(true);

    // 計測開始 → 1回目作業 (20秒), リピート表示 03
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('repeat-work-run');
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);

    // 1回目作業完了 → 3秒切替アラーム → 1回目休憩
    clock.advance(20_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-phase-alarm');
    expect(events[events.length - 1]).toMatchObject({
      type: 'alarm-start',
      kind: 'phase-switch',
      durationMs: ALARM_PHASE_SWITCH_MS,
    });

    clock.advance(ALARM_PHASE_SWITCH_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-break-run');
    expect(engine.getSnapshot().repeatIcon).toBe('break');
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);

    // 1回目休憩完了 → 3秒切替アラーム → 2回目作業 (残り02)
    clock.advance(10_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-phase-alarm');
    clock.advance(ALARM_PHASE_SWITCH_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-work-run');
    expect(engine.getSnapshot().displayRepeatCount).toBe(2);

    // 2回目作業 → 2回目休憩 → 3回目作業 (残り01)
    clock.advance(20_000);
    engine.tick();
    clock.advance(ALARM_PHASE_SWITCH_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-break-run');
    clock.advance(10_000);
    engine.tick();
    clock.advance(ALARM_PHASE_SWITCH_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-work-run');
    expect(engine.getSnapshot().displayRepeatCount).toBe(1);

    // 3回目作業完了 → 休憩なしで全完了アラーム (10秒)
    clock.advance(20_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-done-alarm');
    expect(events[events.length - 1]).toMatchObject({
      type: 'alarm-start',
      kind: 'complete',
      durationMs: ALARM_COMPLETE_MS,
    });

    // 10秒後に設定確定画面 (repeat-ready) へ復帰
    clock.advance(ALARM_COMPLETE_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-ready');
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);
  });

  it('リピート数1回の場合は休憩時間を計測せず完了する', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);
    engine.applyRepeatPreset(20, 10, 1);

    engine.pressStartStop();
    clock.advance(20_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-done-alarm');
  });

  it('リセット(短押し)で1つ前の画面へ、オールリセット(長押し)で初期画面へ戻る', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);
    engine.pressMode();

    engine.adjustByDelta(10); // work 10m
    engine.pressStartStop();
    engine.adjustByDelta(1); // break 1m
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('repeat-set-count');

    // 短押し: リピート数 → 休憩設定
    engine.pressReset();
    expect(engine.getSnapshot().state).toBe('repeat-set-break');

    // 短押し: 休憩設定 → 作業設定
    engine.pressReset();
    expect(engine.getSnapshot().state).toBe('repeat-set-work');

    // 再度設定して確定後、オールリセットで一気に初期画面へ
    engine.pressStartStop();
    engine.adjustByDelta(1);
    engine.pressStartStop();
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('repeat-ready');

    engine.pressAllReset();
    expect(engine.getSnapshot().state).toBe('repeat-init');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
  });

  it('リピート計測中（作業中・休憩中・切替アラーム中）でも直接リセットで設定確定画面へ戻る', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high' }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    engine.applyRepeatPreset(20, 10, 3);

    // 作業中に直接リセット → 設定確定画面 (repeat-ready: 作業20秒 ×3)
    engine.pressStartStop();
    clock.advance(8_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-work-run');
    expect(engine.pressReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('repeat-ready');
    expect(engine.getSnapshot().displaySeconds).toBe(20);
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);

    // 切替アラーム中に直接リセット → アラーム停止して設定確定画面へ
    engine.pressStartStop();
    clock.advance(20_000);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-phase-alarm');
    expect(engine.pressReset()).toBe(true);
    expect(events.some((e) => e.type === 'alarm-stop')).toBe(true);
    expect(engine.getSnapshot().state).toBe('repeat-ready');
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);

    // 休憩中に直接リセット → 設定確定画面へ
    engine.pressStartStop();
    clock.advance(20_000);
    engine.tick();
    clock.advance(ALARM_PHASE_SWITCH_MS);
    engine.tick();
    expect(engine.getSnapshot().state).toBe('repeat-break-run');
    clock.advance(4_000);
    engine.tick();
    expect(engine.pressReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('repeat-ready');
    expect(engine.getSnapshot().repeatIcon).toBe('work');
    expect(engine.getSnapshot().displayRepeatCount).toBe(3);

    // 作業中に直接オールリセット → 初期画面 (repeat-init: 00M00S)
    engine.pressStartStop();
    clock.advance(5_000);
    engine.tick();
    expect(engine.pressAllReset()).toBe(true);
    expect(engine.getSnapshot().state).toBe('repeat-init');
    expect(engine.getSnapshot().displaySeconds).toBe(0);
  });

  it('モード切替しても各モードの設定画面が独立して保持される', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);

    // 通常モードで 15分 設定
    engine.setNormalTimeDirectly(15 * 60);
    expect(engine.getSnapshot().displayMinutes).toBe(15);

    // リピートモードへ切替して 25分/5分×4回 を設定
    engine.applyRepeatPreset(25 * 60, 5 * 60, 4);
    expect(engine.getSnapshot().mode).toBe('repeat');
    expect(engine.getSnapshot().displayMinutes).toBe(25);
    expect(engine.getSnapshot().displayRepeatCount).toBe(4);

    // 通常モードへ戻すと 15分 が保持されている
    engine.pressMode();
    expect(engine.getSnapshot().mode).toBe('normal');
    expect(engine.getSnapshot().displayMinutes).toBe(15);

    // リピートモードへ戻すと 25分/5分×4回 が保持されている
    engine.pressMode();
    expect(engine.getSnapshot().mode).toBe('repeat');
    expect(engine.getSnapshot().displayMinutes).toBe(25);
    expect(engine.getSnapshot().displayRepeatCount).toBe(4);
  });

  it('カウントダウン実行中はサブ秒単位で barProgress と remainingMs が連続減少する', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);

    engine.setNormalTimeDirectly(10); // 10秒
    expect(engine.getSnapshot().barProgress).toBe(1);
    expect(engine.getSnapshot().totalMs).toBe(10_000);

    engine.pressStartStop();
    clock.advance(2_500); // 2.5秒経過 → 残り7.5秒
    engine.tick();
    const snap = engine.getSnapshot();
    expect(snap.remainingMs).toBe(7_500);
    expect(snap.totalMs).toBe(10_000);
    expect(snap.barProgress).toBeCloseTo(0.75, 5);
  });
});
