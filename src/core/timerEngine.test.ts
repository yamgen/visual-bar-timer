import { describe, expect, it } from 'vitest';
import { computeCountdownBars, computeCountupBars, formatVbtTime } from './barMath';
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
    expect(formatVbtTime(MAX_COUNTDOWN_SECONDS)).toBe('199M50S');
    expect(formatVbtTime(MAX_COUNTUP_SECONDS)).toBe('199M59S');
  });
});

describe('TimerEngine - 通常計測モード', () => {
  it('ダイヤル操作: 10秒刻み、押し込みで1分刻み、00M00Sから逆回転で199M50Sへラップアラウンド', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine(undefined, clock);

    expect(engine.getSnapshot().activeDialUnit).toBe('seconds');
    expect(engine.getSnapshot().litBars).toBe(0);

    // 00M00S から反時計回り → 199M50S
    engine.rotateDial(-1);
    expect(engine.getSnapshot().displayMinutes).toBe(199);
    expect(engine.getSnapshot().displaySeconds).toBe(50);
    expect(engine.getSnapshot().litBars).toBe(20);

    // 199M50S から時計回り → 00M00S
    engine.rotateDial(1);
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(0);

    // 10秒刻みで3回 → 00M30S
    engine.rotateDial(3);
    expect(engine.getSnapshot().displayMinutes).toBe(0);
    expect(engine.getSnapshot().displaySeconds).toBe(30);

    // ダイヤル押し込み → 分の位へジャンプ
    engine.pressDialPush();
    expect(engine.getSnapshot().activeDialUnit).toBe('minutes');

    // 分を2回増やす → 02M30S
    engine.rotateDial(2);
    expect(engine.getSnapshot().displayMinutes).toBe(2);
    expect(engine.getSnapshot().displaySeconds).toBe(30);
  });

  it('カウントダウン計測・一時停止・計測半分通知・10秒完了アラーム・直前設定画面への復帰', () => {
    const clock = new FakeClock();
    const engine = new TimerEngine({ volume: 'high', halfNotifyEnabled: true }, clock);
    const events: EngineEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // 1分 (60秒) 設定
    engine.pressDialPush();
    engine.rotateDial(1);
    expect(engine.getSnapshot().displayMinutes).toBe(1);
    expect(engine.getSnapshot().displaySeconds).toBe(0);
    expect(engine.getSnapshot().litBars).toBe(20);

    // スタート
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('normal-countdown-run');
    expect(engine.canSwitchMode()).toBe(false);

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

    engine.rotateDial(2); // 20秒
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

    // 作業時間: 20秒設定（設定途中はモード切替不可＆数値点滅）
    engine.rotateDial(2);
    expect(engine.getSnapshot().state).toBe('repeat-set-work');
    expect(engine.getSnapshot().blinkTime).toBe(true);
    expect(engine.canSwitchMode()).toBe(false);
    engine.pressStartStop(); // 決定

    // 休憩時間: 10秒設定
    expect(engine.getSnapshot().state).toBe('repeat-set-break');
    expect(engine.getSnapshot().repeatIcon).toBe('break');
    engine.rotateDial(1);
    engine.pressStartStop(); // 決定

    // リピート数: 初期01 → 03に設定
    expect(engine.getSnapshot().state).toBe('repeat-set-count');
    expect(engine.getSnapshot().displayRepeatCount).toBe(1);
    expect(engine.getSnapshot().blinkRepeatCount).toBe(true);
    engine.rotateDial(2); // 03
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

    engine.rotateDial(3); // work 30s
    engine.pressStartStop();
    engine.rotateDial(1); // break 10s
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
    engine.rotateDial(1);
    engine.pressStartStop();
    engine.pressStartStop();
    expect(engine.getSnapshot().state).toBe('repeat-ready');

    engine.pressAllReset();
    expect(engine.getSnapshot().state).toBe('repeat-init');
    expect(engine.getSnapshot().displayMinutes).toBe(0);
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
});
