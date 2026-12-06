import {
  COUNTUP_MS_PER_BAR,
  MAX_COUNTUP_SECONDS,
  TOTAL_BARS,
} from './types';

/**
 * カウントダウン時の点灯目盛り数 (0..20) を計算する。
 * - 設定時間 0 または 残り時間 0 以下 → 0
 * - 残り時間 > 0 → ceil((remainingMs / totalMs) * 20)、上限 20
 *   残り時間がちょうど 50% の瞬間に 10 個（青・緑が全消灯）となる。
 */
export function computeCountdownBars(remainingMs: number, totalMs: number): number {
  if (totalMs <= 0 || remainingMs <= 0) {
    return 0;
  }
  const ratio = remainingMs / totalMs;
  const raw = Math.ceil(ratio * TOTAL_BARS);
  return Math.max(1, Math.min(TOTAL_BARS, raw));
}

/**
 * カウントアップ時の点灯目盛り数 (0..20) を計算する。
 * - 1目盛りあたり約10分（600秒）固定で左から右へ増加。
 * - 上限 199分59秒 到達時は 20 個全点灯。
 */
export function computeCountupBars(elapsedMs: number): number {
  if (elapsedMs <= 0) {
    return 0;
  }
  const maxMs = MAX_COUNTUP_SECONDS * 1000;
  if (elapsedMs >= maxMs) {
    return TOTAL_BARS;
  }
  const bars = Math.floor(elapsedMs / COUNTUP_MS_PER_BAR);
  return Math.max(0, Math.min(TOTAL_BARS, bars));
}

/**
 * カウントダウン時のなめらかなバー進捗率 (0.0..1.0) を計算する。
 */
export function computeCountdownProgress(remainingMs: number, totalMs: number): number {
  if (totalMs <= 0 || remainingMs <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1, remainingMs / totalMs));
}

/**
 * カウントアップ時のなめらかなバー進捗率 (0.0..1.0) を計算する。
 */
export function computeCountupProgress(elapsedMs: number): number {
  if (elapsedMs <= 0) {
    return 0;
  }
  const maxMs = MAX_COUNTUP_SECONDS * 1000;
  return Math.max(0, Math.min(1, elapsedMs / maxMs));
}

/**
 * 秒数を (分, 秒) の組に変換する。
 */
export function splitMinutesSeconds(totalSeconds: number): {
  minutes: number;
  seconds: number;
} {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  return {
    minutes: Math.floor(clamped / 60),
    seconds: clamped % 60,
  };
}

/**
 * 指定された秒数を VBT20 表示形式（例: "60M00S"）にフォーマットする。
 */
export function formatVbtTime(totalSeconds: number): string {
  const { minutes, seconds } = splitMinutesSeconds(totalSeconds);
  const minStr = minutes >= 100 ? String(minutes) : String(minutes).padStart(2, '0');
  const secStr = String(seconds).padStart(2, '0');
  return `${minStr}M${secStr}S`;
}
