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
 * 残り時間・経過時間に合わせて60fpsでなめらかに伸縮する4色プログレスバー。
 * 画面上部の10px全幅オーバーレイおよび設定画面内ミニプレビューの両方で使用する。
 */
export class BarDisplay {
  private readonly track: HTMLDivElement;
  private readonly fill: HTMLDivElement;
  private readonly tip: HTMLDivElement;

  private rafId: number | null = null;
  private currentSnap: TimerSnapshot | null = null;
  private localAnchorMs = 0;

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
  }

  public sync(snapshot: TimerSnapshot, syncedAtEpochMs = Date.now()): void {
    this.currentSnap = snapshot;
    const driftFromSync = Math.max(0, Date.now() - syncedAtEpochMs);
    this.localAnchorMs = performance.now() - driftFromSync;

    const activeSmooth =
      snapshot.isRunning && !snapshot.isAlarming && snapshot.totalMs > 0;

    this.track.classList.toggle('is-running', activeSmooth);
    this.track.classList.toggle('is-alarming', snapshot.isAlarming);
    this.track.classList.toggle('is-break', snapshot.repeatIcon === 'break');
    this.track.classList.toggle('is-easing', !activeSmooth);

    if (activeSmooth) {
      this.renderFrame();
      this.startLoop();
    } else {
      this.stopLoop();
      this.applyRatio(snapshot.barProgress, snapshot.isAlarming, false);
    }
  }

  public destroy(): void {
    this.stopLoop();
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    const step = () => {
      this.rafId = null;
      if (!this.currentSnap || !this.currentSnap.isRunning || this.currentSnap.isAlarming) {
        return;
      }
      this.renderFrame();
      this.rafId = window.requestAnimationFrame(step);
    };
    this.rafId = window.requestAnimationFrame(step);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private renderFrame(): void {
    const snap = this.currentSnap;
    if (!snap) return;

    const dt = Math.max(0, performance.now() - this.localAnchorMs);
    let ratio = snap.barProgress;

    if (snap.totalMs > 0) {
      if (snap.barDirection === 'countdown') {
        const liveRemaining = Math.max(0, snap.remainingMs - dt);
        ratio = Math.max(0, Math.min(1, liveRemaining / snap.totalMs));
      } else {
        const liveElapsed = Math.min(snap.totalMs, snap.elapsedMs + dt);
        ratio = Math.max(0, Math.min(1, liveElapsed / snap.totalMs));
      }
    }

    this.applyRatio(ratio, snap.isAlarming, true);
  }

  private applyRatio(ratio: number, isAlarming: boolean, isMoving: boolean): void {
    const clamped = Math.max(0, Math.min(1, ratio));
    const rightInsetPct = ((1 - clamped) * 100).toFixed(4);
    const pctStr = (clamped * 100).toFixed(4);

    this.fill.style.clipPath = `inset(0 ${rightInsetPct}% 0 0)`;
    this.tip.style.left = `${pctStr}%`;
    this.tip.classList.toggle('is-visible', isMoving && clamped > 0.002 && clamped < 0.998);

    const zone = getProgressZoneColor(clamped);
    this.track.dataset.zone = zone;
    this.track.classList.toggle('is-empty', clamped <= 0.0001 && !isAlarming);
    this.track.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  }
}
