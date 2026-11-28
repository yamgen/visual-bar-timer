import { TOTAL_BARS } from '../core/types';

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

export class BarDisplay {
  private readonly segments: HTMLDivElement[] = [];

  constructor(container: HTMLElement) {
    container.innerHTML = '';
    const track = document.createElement('div');
    track.className = 'vbt-bar-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', String(TOTAL_BARS));
    track.setAttribute('aria-label', '残り時間・経過時間バー');

    for (let i = 0; i < TOTAL_BARS; i++) {
      const seg = document.createElement('div');
      const color = getBarZoneColor(i);
      seg.className = `vbt-bar-seg zone-${color}`;
      seg.dataset.index = String(i);
      // 5個ごとの区切りを視覚的にわずかに強調して4色エリアを認識しやすくする
      if (i === 4 || i === 9 || i === 14) {
        seg.classList.add('zone-end');
      }
      track.appendChild(seg);
      this.segments.push(seg);
    }

    container.appendChild(track);
  }

  public update(litBars: number): void {
    const clamped = Math.max(0, Math.min(TOTAL_BARS, Math.round(litBars)));
    for (let i = 0; i < TOTAL_BARS; i++) {
      const isLit = i < clamped;
      this.segments[i].classList.toggle('is-lit', isLit);
    }
    const track = this.segments[0]?.parentElement;
    if (track) {
      track.setAttribute('aria-valuenow', String(clamped));
    }
  }
}
