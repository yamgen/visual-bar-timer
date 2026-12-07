export interface BarPixelUpdateDecision {
  shouldUpdate: boolean;
  nextPx: number;
  clampedRatio: number;
}

const ENDPOINT_EPSILON = 0.0001;
const ENDPOINT_PX_EPSILON = 0.001;

/**
 * バーの現在進捗率と前回描画時のピクセル位置を比較し、
 * 再描画（DOM更新）が必要かどうかを判定する。
 *
 * - 強制更新時（停止中・状態変化・リサイズ等）または初回描画時は常に更新する
 * - 0% または 100% の端点到達時は 1px 未満でも確実に描き切る
 * - それ以外の計測中は minDeltaPx (既定 1px) 以上動いたときだけ更新する
 */
export function shouldUpdateBarRender(
  prevPx: number | null,
  nextRatio: number,
  widthPx: number,
  forceUpdate: boolean,
  minDeltaPx = 1,
): BarPixelUpdateDecision {
  const clampedRatio = Number.isFinite(nextRatio)
    ? Math.max(0, Math.min(1, nextRatio))
    : 0;
  const effectiveWidth = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 1000;
  const nextPx = clampedRatio * effectiveWidth;

  if (forceUpdate || prevPx === null) {
    return { shouldUpdate: true, nextPx, clampedRatio };
  }

  const deltaPx = Math.abs(nextPx - prevPx);
  const atEndpoint =
    clampedRatio <= ENDPOINT_EPSILON || clampedRatio >= 1 - ENDPOINT_EPSILON;

  if (atEndpoint && deltaPx > ENDPOINT_PX_EPSILON) {
    return { shouldUpdate: true, nextPx, clampedRatio };
  }

  return {
    shouldUpdate: deltaPx >= minDeltaPx,
    nextPx,
    clampedRatio,
  };
}
