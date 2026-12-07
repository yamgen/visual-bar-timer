/**
 * ネガティブ液晶の 7セグメント LED/LCD 桁を SVG で精密描画するコンポーネント。
 * セグメント名:
 *   a: 上, b: 右上, c: 右下, d: 下, e: 左下, f: 左上, g: 中央
 */
const DIGIT_SEGMENTS: Record<string, readonly string[]> = {
  '0': ['a', 'b', 'c', 'd', 'e', 'f'],
  '1': ['b', 'c'],
  '2': ['a', 'b', 'g', 'e', 'd'],
  '3': ['a', 'b', 'g', 'c', 'd'],
  '4': ['f', 'g', 'b', 'c'],
  '5': ['a', 'f', 'g', 'c', 'd'],
  '6': ['a', 'f', 'g', 'c', 'd', 'e'],
  '7': ['a', 'b', 'c'],
  '8': ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
  '9': ['a', 'b', 'c', 'd', 'f', 'g'],
  '': [],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

// 標準7セグメントのポリゴン座標 (viewBox="0 0 28 50")
const SEGMENT_POLYGONS: Record<string, string> = {
  a: '5,2 23,2 20,6 8,6',
  b: '24,3 26,5 25,23 22,25 20,22 21,6',
  c: '22,26 25,28 24,45 22,47 19,43 20,28',
  d: '7,44 19,44 22,48 4,48',
  e: '4,28 7,26 8,28 7,43 3,47 2,45',
  f: '5,3 8,6 7,22 4,25 2,23 3,5',
  g: '6,23 21,23 23,25 21,27 6,27 4,25',
};

// 百の位（VBT20実機の5桁表示では最大199のため "1" 専用のスッキリした幅狭桁）
const HUNDREDS_POLYGONS: Record<string, string> = {
  b: '7,3 10,5 9,23 6,25 4,22 5,6',
  c: '6,26 9,28 8,45 6,47 3,43 4,28',
};

export class SevenSegDigit {
  public readonly el: SVGSVGElement;
  private readonly polys = new Map<string, SVGPolygonElement>();
  private readonly narrow: boolean;
  private lastValue: string | null = null;

  constructor(narrow = false, className = 'vbt-digit-svg') {
    this.narrow = narrow;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', narrow ? '0 0 12 50' : '0 0 28 50');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add(className);
    if (narrow) svg.classList.add('is-narrow');

    const map = narrow ? HUNDREDS_POLYGONS : SEGMENT_POLYGONS;
    for (const [key, points] of Object.entries(map)) {
      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute('points', points);
      poly.classList.add('seg');
      svg.appendChild(poly);
      this.polys.set(key, poly);
    }

    this.el = svg;
  }

  public setDigit(value: string): void {
    if (this.lastValue === value) return;
    this.lastValue = value;
    const active = DIGIT_SEGMENTS[value] ?? [];
    for (const [key, poly] of this.polys.entries()) {
      const on = active.includes(key);
      poly.classList.toggle('is-on', on);
    }
    if (this.narrow) {
      this.el.classList.toggle('is-active', value === '1');
    }
  }
}

export class TimerDigitDisplay {
  private readonly minHundreds: SevenSegDigit;
  private readonly minTens: SevenSegDigit;
  private readonly minOnes: SevenSegDigit;
  private readonly secTens: SevenSegDigit;
  private readonly secOnes: SevenSegDigit;
  private readonly minUnitMark: HTMLSpanElement;
  private readonly secUnitMark: HTMLSpanElement;
  private readonly root: HTMLDivElement;

  private lastMinutes: number | null = null;
  private lastSeconds: number | null = null;
  private lastActiveUnit: 'minutes' | 'seconds' | null | undefined = undefined;
  private lastBlink: boolean | null = null;

  constructor(container: HTMLElement, onSelectUnit?: (unit: 'minutes' | 'seconds') => void) {
    container.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'vbt-time-digits';

    const minGroup = document.createElement('div');
    minGroup.className = 'vbt-unit-group vbt-min-group';
    minGroup.title = 'クリックで「分」を選択';
    if (onSelectUnit) {
      minGroup.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelectUnit('minutes');
      });
    }

    const minDigitsWrap = document.createElement('div');
    minDigitsWrap.className = 'vbt-digits-row';
    this.minHundreds = new SevenSegDigit(true);
    this.minTens = new SevenSegDigit(false);
    this.minOnes = new SevenSegDigit(false);
    minDigitsWrap.append(this.minHundreds.el, this.minTens.el, this.minOnes.el);

    const minUnitCol = document.createElement('div');
    minUnitCol.className = 'vbt-unit-col';
    const minLabel = document.createElement('span');
    minLabel.className = 'vbt-unit-letter';
    minLabel.textContent = 'M';
    minUnitCol.appendChild(minLabel);

    this.minUnitMark = document.createElement('span');
    this.minUnitMark.className = 'vbt-cursor-mark';

    minGroup.append(minDigitsWrap, minUnitCol, this.minUnitMark);

    const secGroup = document.createElement('div');
    secGroup.className = 'vbt-unit-group vbt-sec-group';
    secGroup.title = 'クリックで「秒」を選択';
    if (onSelectUnit) {
      secGroup.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelectUnit('seconds');
      });
    }

    const secDigitsWrap = document.createElement('div');
    secDigitsWrap.className = 'vbt-digits-row';
    this.secTens = new SevenSegDigit(false);
    this.secOnes = new SevenSegDigit(false);
    secDigitsWrap.append(this.secTens.el, this.secOnes.el);

    const secUnitCol = document.createElement('div');
    secUnitCol.className = 'vbt-unit-col';
    const secLabel = document.createElement('span');
    secLabel.className = 'vbt-unit-letter';
    secLabel.textContent = 'S';
    secUnitCol.appendChild(secLabel);

    this.secUnitMark = document.createElement('span');
    this.secUnitMark.className = 'vbt-cursor-mark';

    secGroup.append(secDigitsWrap, secUnitCol, this.secUnitMark);

    root.append(minGroup, secGroup);
    container.appendChild(root);
    this.root = root;
  }

  public update(
    minutes: number,
    seconds: number,
    activeUnit: 'minutes' | 'seconds' | null,
    blink: boolean,
  ): void {
    const clampedMin = Math.max(0, Math.min(199, Math.floor(minutes)));
    const clampedSec = Math.max(0, Math.min(59, Math.floor(seconds)));

    if (clampedMin !== this.lastMinutes || clampedSec !== this.lastSeconds) {
      const h = clampedMin >= 100 ? '1' : '';
      const mStr = String(clampedMin % 100).padStart(2, '0');
      const sStr = String(clampedSec).padStart(2, '0');

      this.minHundreds.setDigit(h);
      this.minTens.setDigit(mStr[0]);
      this.minOnes.setDigit(mStr[1]);
      this.secTens.setDigit(sStr[0]);
      this.secOnes.setDigit(sStr[1]);

      this.root.setAttribute(
        'aria-label',
        `${clampedMin}分${sStr}秒`,
      );
      this.lastMinutes = clampedMin;
      this.lastSeconds = clampedSec;
    }

    if (this.lastActiveUnit !== activeUnit) {
      this.minUnitMark.classList.toggle('is-visible', activeUnit === 'minutes');
      this.secUnitMark.classList.toggle('is-visible', activeUnit === 'seconds');
      this.lastActiveUnit = activeUnit;
    }

    if (this.lastBlink !== blink) {
      this.root.classList.toggle('is-blinking', blink);
      this.lastBlink = blink;
    }
  }
}

export class RepeatCountDisplay {
  private readonly tens: SevenSegDigit;
  private readonly ones: SevenSegDigit;
  private readonly root: HTMLDivElement;

  private lastCount: number | null | undefined = undefined;
  private lastBlink: boolean | null = null;

  constructor(container: HTMLElement) {
    container.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'vbt-repeat-count';

    const prefix = document.createElement('span');
    prefix.className = 'vbt-repeat-prefix';
    prefix.textContent = '×';

    this.tens = new SevenSegDigit(false, 'vbt-repeat-digit-svg');
    this.ones = new SevenSegDigit(false, 'vbt-repeat-digit-svg');

    root.append(prefix, this.tens.el, this.ones.el);
    container.appendChild(root);
    this.root = root;
  }

  public update(count: number | null, blink: boolean): void {
    if (this.lastCount === count && this.lastBlink === blink) {
      return;
    }
    this.lastCount = count;
    this.lastBlink = blink;

    if (count === null) {
      this.root.classList.remove('is-visible', 'is-blinking');
      this.tens.setDigit('');
      this.ones.setDigit('');
      return;
    }
    const str = String(Math.max(0, Math.min(99, Math.floor(count)))).padStart(2, '0');
    this.tens.setDigit(str[0]);
    this.ones.setDigit(str[1]);
    this.root.classList.add('is-visible');
    this.root.classList.toggle('is-blinking', blink);
    this.root.setAttribute('aria-label', `リピート数 ${count}回`);
  }
}
