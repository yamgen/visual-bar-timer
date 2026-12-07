import { shouldUpdateBarRender } from '../core/barRenderUtils';
import { TimerSnapshot } from '../core/types';

export type BarZoneColor = 'red' | 'yellow' | 'green' | 'blue';

/**
 * 0-indexed (0..19) のバー番号に対応する実機 VBT20 の4色エリアを返す。
 * 左から 赤(5) → 黄(5) → 緑(5) → 青(5)
 */
export function getBarZoneColor(index: number): BarZoneColor {
  if (index < 5) return 'red';
  if (index < 10) return 'yellow';
  if (index < 15) return 'green';
  return 'blue';
}

/**
 * 連続進捗率 (0.0..1.0) に対応する現在のカラーゾーンを返す。
 */
export function getProgressZoneColor(ratio: number): BarZoneColor | 'none' {
  if (ratio <= 0) return 'none';
  if (ratio <= 0.25) return 'red';
  if (ratio <= 0.5) return 'yellow';
  if (ratio <= 0.75) return 'green';
  return 'blue';
}

/**
 * 残り時間・経過時間に合わせて伸縮する省CPU設計の4色プログレスバー。
 * 60fps の rAF ループを廃止し、秒更新 (1fps) ＋ 1px 差分スキップで DOM 更新を最小化する。
 * 画面上下の全幅オーバーレイおよび設定画面内ミニプレビューの両方で使用する。
 */
export class BarDisplay {
  private readonly track: HTMLDivElement;
  private readonly fill: HTMLDivElement;
  private readonly tip: HTMLDivElement;
  private readonly resizeObserver: ResizeObserver | null = null;

  private trackWidthPx = 0;
  private paused = false;
  private latestSnapshot: TimerSnapshot | null = null;

  private lastRenderedPx: number | null = null;
  private lastZone: BarZoneColor | 'none' | null = null;
  private lastIsEmpty: boolean | null = null;
  private lastTipVisible: boolean | null = null;
  private lastAriaValue: number | null = null;
  private lastIsRunning: boolean | null = null;
  private lastIsAlarming: boolean | null = null;
  private lastIsBreak: boolean | null = null;
  private lastIsEasing: boolean | null = null;

  constructor(container: HTMLElement) {
    container.innerHTML = '';

    const track = document.createElement('div');
    track.className = 'vbt-smooth-bar-track is-empty';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', '0');
    track.setAttribute('aria-label', '残り時間・経過時間バー');

    const fill = document.createElement('div');
    fill.className = 'vbt-smooth-bar-fill';

    const ticks = document.createElement('div');
    ticks.className = 'vbt-smooth-bar-ticks';
    ticks.setAttribute('aria-hidden', 'true');
    fill.appendChild(ticks);

    const tip = document.createElement('div');
    tip.className = 'vbt-smooth-bar-tip';
    tip.setAttribute('aria-hidden', 'true');

    track.append(fill, tip);
    container.appendChild(track);

    this.track = track;
    this.fill = fill;
    this.tip = tip;

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        const nextWidth = entry ? Math.round(entry.contentRect.width) : 0;
        if (nextWidth > 0 && nextWidth !== this.trackWidthPx) {
          this.trackWidthPx = nextWidth;
          if (!this.paused && this.latestSnapshot) {
            this.applySnapshot(this.latestSnapshot, true);
          }
        }
      });
      this.resizeObserver.observe(track);
    }
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused && this.latestSnapshot) {
      this.applySnapshot(this.latestSnapshot, true);
    }
  }

  public sync(snapshot: TimerSnapshot, _syncedAtEpochMs = Date.now()): void {
    this.latestSnapshot = snapshot;
    if (this.paused) return;
    this.applySnapshot(snapshot, false);
  }

  public destroy(): void {
    this.resizeObserver?.disconnect();
  }

  private applySnapshot(snapshot: TimerSnapshot, forceVisual: boolean): void {
    const activeRunning =
      snapshot.isRunning && !snapshot.isAlarming && snapshot.totalMs > 0;
    const isBreak = snapshot.repeatIcon === 'break';
    const isEasing = !activeRunning;

    const stateChanged =
      this.lastIsRunning !== activeRunning ||
      this.lastIsAlarming !== snapshot.isAlarming ||
      this.lastIsBreak !== isBreak ||
      this.lastIsEasing !== isEasing;

    if (this.lastIsRunning !== activeRunning) {
      this.track.classList.toggle('is-running', activeRunning);
      this.lastIsRunning = activeRunning;
    }
    if (this.lastIsAlarming !== snapshot.isAlarming) {
      this.track.classList.toggle('is-alarming', snapshot.isAlarming);
      this.lastIsAlarming = snapshot.isAlarming;
    }
    if (this.lastIsBreak !== isBreak) {
      this.track.classList.toggle('is-break', isBreak);
      this.lastIsBreak = isBreak;
    }
    if (this.lastIsEasing !== isEasing) {
      this.track.classList.toggle('is-easing', isEasing);
      this.lastIsEasing = isEasing;
    }

    const forceUpdate = forceVisual || stateChanged || !activeRunning;
    this.applyRatio(snapshot.barProgress, snapshot.isAlarming, activeRunning, forceUpdate);
  }

  private resolveTrackWidth(): number {
    if (this.trackWidthPx > 0) {
      return this.trackWidthPx;
    }
    const measured = this.track.clientWidth;
    if (measured > 0) {
      this.trackWidthPx = measured;
    }
    return this.trackWidthPx;
  }

  private applyRatio(
    ratio: number,
    isAlarming: boolean,
    isMoving: boolean,
    forceUpdate: boolean,
  ): void {
    const widthPx = this.resolveTrackWidth();
    const decision = shouldUpdateBarRender(
      this.lastRenderedPx,
      ratio,
      widthPx,
      forceUpdate,
      1,
    );

    if (!decision.shouldUpdate) {
      return;
    }

    this.lastRenderedPx = decision.nextPx;
    const clamped = decision.clampedRatio;
    const rightInsetPct = ((1 - clamped) * 100).toFixed(4);

    this.fill.style.clipPath = `inset(0 ${rightInsetPct}% 0 0)`;

    const tipVisible = isMoving && clamped > 0.002 && clamped < 0.998;
    if (tipVisible) {
      if (widthPx > 0) {
        if (this.tip.style.left !== '') {
          this.tip.style.left = '';
        }
        this.tip.style.transform = `translate3d(${decision.nextPx.toFixed(1)}px, 0, 0)`;
      } else {
        if (this.tip.style.transform !== '') {
          this.tip.style.transform = '';
        }
        this.tip.style.left = `${(clamped * 100).toFixed(4)}%`;
      }
    }
    if (this.lastTipVisible !== tipVisible) {
      this.tip.classList.toggle('is-visible', tipVisible);
      this.lastTipVisible = tipVisible;
    }

    const zone = getProgressZoneColor(clamped);
    if (this.lastZone !== zone) {
      this.track.dataset.zone = zone;
      this.lastZone = zone;
    }

    const isEmpty = clamped <= 0.0001 && !isAlarming;
    if (this.lastIsEmpty !== isEmpty) {
      this.track.classList.toggle('is-empty', isEmpty);
      this.lastIsEmpty = isEmpty;
    }

    const ariaVal = Math.round(clamped * 100);
    if (this.lastAriaValue !== ariaVal) {
      this.track.setAttribute('aria-valuenow', String(ariaVal));
      this.lastAriaValue = ariaVal;
    }
  }
}
