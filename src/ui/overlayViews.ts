import { OverlaySyncPayload } from '../core/types';
import { BarDisplay, getProgressZoneColor } from './barDisplay';
import {
  endTimerWindowDrag,
  isElectronEnv,
  moveTimerWindowDrag,
  startTimerWindowDrag,
} from './desktopBridge';
import { LCD_ICONS } from './icons';
import { TimerDigitDisplay } from './sevenSegment';

const DRAG_THRESHOLD_PX = 3;

/**
 * 画面上部または下部・幅いっぱい・縦10px のなめらかプログレスバーオーバーレイ
 */
export class TopBarOverlayView {
  private readonly root: HTMLElement;
  private readonly barDisplay: BarDisplay;
  private lastBodyColor: string | null = null;
  private lastBarPosition: string | null = null;
  private lastBarOpacity: number | null = null;
  private lastBarThickness: number | null = null;

  constructor(container: HTMLElement) {
    this.root = container;
    this.barDisplay = new BarDisplay(container);
  }

  public applySync(payload: OverlaySyncPayload): void {
    const { snapshot, desktop, syncedAtEpochMs } = payload;
    if (this.lastBarPosition !== desktop.barPosition) {
      document.body.dataset.barPosition = desktop.barPosition;
      this.root.dataset.barPosition = desktop.barPosition;
      this.lastBarPosition = desktop.barPosition;
    }
    if (this.lastBodyColor !== desktop.bodyColor) {
      this.root.dataset.bodyColor = desktop.bodyColor;
      this.lastBodyColor = desktop.bodyColor;
    }
    if (this.lastBarOpacity !== desktop.barOpacity) {
      this.root.style.setProperty('--bar-opacity', String(desktop.barOpacity));
      this.lastBarOpacity = desktop.barOpacity;
    }
    if (this.lastBarThickness !== desktop.barThickness) {
      this.root.style.setProperty('--bar-thickness', `${desktop.barThickness}px`);
      this.lastBarThickness = desktop.barThickness;
    }
    this.barDisplay.sync(snapshot, syncedAtEpochMs);
  }

  public destroy(): void {
    this.barDisplay.destroy();
  }
}

export interface CornerTimerCallbacks {
  onStartStop: () => void;
  onReset?: () => void;
  onOpenSettings: () => void;
  onContextMenu: () => void;
}

/**
 * 画面右下（ドラッグ移動対応）・縦50px 透過最前面オーバーレイ
 */
export class CornerTimerOverlayView {
  private readonly root: HTMLElement;
  private readonly pill: HTMLDivElement;
  private readonly accentBar: HTMLDivElement;
  private readonly digitDisplay: TimerDigitDisplay;
  private readonly metaPhase: HTMLSpanElement;
  private readonly metaRepeat: HTMLSpanElement;
  private readonly metaMode: HTMLSpanElement;
  private readonly iconHalf: HTMLSpanElement;
  private readonly iconMute: HTMLSpanElement;
  private readonly btnToggle: HTMLButtonElement;
  private readonly btnSettings: HTMLButtonElement;

  private lastBodyColor: string | null = null;
  private lastTimerOpacity: number | null = null;
  private lastZone: string | null = null;
  private lastIsAlarming: boolean | null = null;
  private lastIsRunningVisual: boolean | null = null;
  private lastPhaseKey: string | null = null;
  private lastRepeatCount: number | null | undefined = undefined;
  private lastRepeatBlink: boolean | null = null;
  private lastHalfOn: boolean | null = null;
  private lastMuteOn: boolean | null = null;
  private lastToggleMode: 'alarming' | 'running' | 'idle' | null = null;

  constructor(container: HTMLElement, callbacks: CornerTimerCallbacks) {
    this.root = container;
    container.innerHTML = '';

    const pill = document.createElement('div');
    pill.className = 'vbt-corner-pill';
    pill.title = 'ドラッグで位置調整 / ダブルクリック・歯車で設定画面を開く / 右クリックでメニュー';

    const accentBar = document.createElement('div');
    accentBar.className = 'vbt-corner-accent';
    accentBar.setAttribute('aria-hidden', 'true');

    const mainCol = document.createElement('div');
    mainCol.className = 'vbt-corner-main';

    const digitsHost = document.createElement('div');
    digitsHost.className = 'vbt-corner-digits';
    this.digitDisplay = new TimerDigitDisplay(digitsHost);

    const metaCol = document.createElement('div');
    metaCol.className = 'vbt-corner-meta';

    const metaTop = document.createElement('div');
    metaTop.className = 'vbt-corner-meta-top';

    const metaPhase = document.createElement('span');
    metaPhase.className = 'vbt-corner-phase';

    const metaRepeat = document.createElement('span');
    metaRepeat.className = 'vbt-corner-repeat';

    const metaMode = document.createElement('span');
    metaMode.className = 'vbt-corner-mode';

    metaTop.append(metaPhase, metaRepeat, metaMode);

    const metaBottom = document.createElement('div');
    metaBottom.className = 'vbt-corner-meta-icons';

    const iconHalf = document.createElement('span');
    iconHalf.className = 'vbt-corner-icon is-half';
    iconHalf.title = '計測半分通知 ON';
    iconHalf.innerHTML = `${LCD_ICONS.halfNotify}<span>1/2</span>`;

    const iconMute = document.createElement('span');
    iconMute.className = 'vbt-corner-icon is-mute';
    iconMute.title = '消音中';
    iconMute.innerHTML = LCD_ICONS.mute;

    metaBottom.append(iconHalf, iconMute);
    metaCol.append(metaTop, metaBottom);

    mainCol.append(digitsHost, metaCol);

    const actions = document.createElement('div');
    actions.className = 'vbt-corner-actions';

    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = 'vbt-corner-btn is-toggle';
    btnToggle.title = 'スタート / ストップ';
    btnToggle.setAttribute('aria-label', 'スタート・ストップ');
    btnToggle.innerHTML = LCD_ICONS.play;
    btnToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      callbacks.onStartStop();
    });

    const btnReset = document.createElement('button');
    btnReset.type = 'button';
    btnReset.className = 'vbt-corner-btn is-reset';
    btnReset.title = 'リセット';
    btnReset.setAttribute('aria-label', 'リセット');
    btnReset.innerHTML = LCD_ICONS.reset;
    btnReset.addEventListener('click', (e) => {
      e.stopPropagation();
      callbacks.onReset?.();
    });

    const btnSettings = document.createElement('button');
    btnSettings.type = 'button';
    btnSettings.className = 'vbt-corner-btn is-settings';
    btnSettings.title = '設定・操作画面を開く';
    btnSettings.setAttribute('aria-label', '設定・操作画面を開く');
    btnSettings.innerHTML = LCD_ICONS.settings;
    btnSettings.addEventListener('click', (e) => {
      e.stopPropagation();
      callbacks.onOpenSettings();
    });

    actions.append(btnToggle, btnReset, btnSettings);

    pill.append(accentBar, mainCol, actions);
    pill.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement)?.closest('button')) return;
      callbacks.onOpenSettings();
    });
    pill.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      callbacks.onContextMenu();
    });

    this.bindDragBehavior(pill);

    container.appendChild(pill);

    this.pill = pill;
    this.accentBar = accentBar;
    this.metaPhase = metaPhase;
    this.metaRepeat = metaRepeat;
    this.metaMode = metaMode;
    this.iconHalf = iconHalf;
    this.iconMute = iconMute;
    this.btnToggle = btnToggle;
    this.btnSettings = btnSettings;
  }

  private bindDragBehavior(pill: HTMLDivElement): void {
    let pointerId: number | null = null;
    let startClientX = 0;
    let startClientY = 0;
    let startLeft = 0;
    let startTop = 0;
    let dragging = false;

    pill.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement)?.closest('button')) return;

      pointerId = e.pointerId;
      startClientX = e.clientX;
      startClientY = e.clientY;
      dragging = false;

      if (!isElectronEnv()) {
        const rect = this.root.getBoundingClientRect();
        startLeft = rect.left;
        startTop = rect.top;
      }

      pill.setPointerCapture(e.pointerId);
    });

    pill.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;

      const dx = e.clientX - startClientX;
      const dy = e.clientY - startClientY;

      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        pill.classList.add('is-dragging');
        if (isElectronEnv()) {
          startTimerWindowDrag();
        }
      }

      if (isElectronEnv()) {
        moveTimerWindowDrag();
      } else {
        const rect = this.root.getBoundingClientRect();
        const maxLeft = Math.max(0, window.innerWidth - rect.width);
        const maxTop = Math.max(0, window.innerHeight - rect.height);
        const nextLeft = Math.max(0, Math.min(maxLeft, startLeft + dx));
        const nextTop = Math.max(0, Math.min(maxTop, startTop + dy));
        this.root.style.left = `${Math.round(nextLeft)}px`;
        this.root.style.top = `${Math.round(nextTop)}px`;
        this.root.style.right = 'auto';
        this.root.style.bottom = 'auto';
      }
    });

    const resetDragState = () => {
      if (pointerId === null) return;
      if (pill.hasPointerCapture(pointerId)) {
        pill.releasePointerCapture(pointerId);
      }
      if (dragging && isElectronEnv()) {
        endTimerWindowDrag();
      }
      pill.classList.remove('is-dragging');
      pointerId = null;
      dragging = false;
    };

    const finishDrag = (e: PointerEvent) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      resetDragState();
    };

    pill.addEventListener('pointerup', finishDrag);
    pill.addEventListener('pointercancel', finishDrag);
    pill.addEventListener('lostpointercapture', finishDrag);
    window.addEventListener('blur', resetDragState);
  }

  public resetPreviewPosition(): void {
    this.root.style.left = '';
    this.root.style.top = '';
    this.root.style.right = '';
    this.root.style.bottom = '';
  }

  public applySync(payload: OverlaySyncPayload): void {
    const { snapshot, desktop } = payload;

    if (this.lastBodyColor !== desktop.bodyColor) {
      this.root.dataset.bodyColor = desktop.bodyColor;
      this.lastBodyColor = desktop.bodyColor;
    }
    if (this.lastTimerOpacity !== desktop.timerOpacity) {
      this.root.style.setProperty('--timer-opacity', String(desktop.timerOpacity));
      this.lastTimerOpacity = desktop.timerOpacity;
    }

    this.digitDisplay.update(
      snapshot.displayMinutes,
      snapshot.displaySeconds,
      null,
      snapshot.blinkTime,
    );

    const zone = snapshot.isAlarming ? 'red' : getProgressZoneColor(snapshot.barProgress);
    if (this.lastZone !== zone) {
      this.accentBar.dataset.zone = zone;
      this.lastZone = zone;
    }

    if (this.lastIsAlarming !== snapshot.isAlarming) {
      this.pill.classList.toggle('is-alarming', snapshot.isAlarming);
      this.lastIsAlarming = snapshot.isAlarming;
    }

    const isRunningVisual = snapshot.isRunning && !snapshot.isAlarming;
    if (this.lastIsRunningVisual !== isRunningVisual) {
      this.pill.classList.toggle('is-running', isRunningVisual);
      this.lastIsRunningVisual = isRunningVisual;
    }

    // フェーズ / モード表示（変化時のみ innerHTML / クラスを更新）
    const phaseKey =
      snapshot.repeatIcon === 'work'
        ? 'work'
        : snapshot.repeatIcon === 'break'
          ? 'break'
          : snapshot.barDirection === 'countup'
            ? 'countup'
            : 'none';
    if (this.lastPhaseKey !== phaseKey) {
      this.lastPhaseKey = phaseKey;
      if (phaseKey === 'work') {
        this.metaPhase.className = 'vbt-corner-phase is-work is-visible';
        this.metaPhase.innerHTML = `${LCD_ICONS.work}`;
        this.metaPhase.title = '作業時間';
        this.metaMode.classList.remove('is-visible');
      } else if (phaseKey === 'break') {
        this.metaPhase.className = 'vbt-corner-phase is-break is-visible';
        this.metaPhase.innerHTML = `${LCD_ICONS.break}`;
        this.metaPhase.title = '休憩時間';
        this.metaMode.classList.remove('is-visible');
      } else {
        this.metaPhase.className = 'vbt-corner-phase';
        this.metaPhase.innerHTML = '';
        if (phaseKey === 'countup') {
          this.metaMode.textContent = 'UP';
          this.metaMode.classList.add('is-visible');
        } else {
          this.metaMode.textContent = '';
          this.metaMode.classList.remove('is-visible');
        }
      }
    }

    if (
      this.lastRepeatCount !== snapshot.displayRepeatCount ||
      this.lastRepeatBlink !== snapshot.blinkRepeatCount
    ) {
      this.lastRepeatCount = snapshot.displayRepeatCount;
      this.lastRepeatBlink = snapshot.blinkRepeatCount;
      if (snapshot.displayRepeatCount !== null) {
        this.metaRepeat.textContent = `×${String(snapshot.displayRepeatCount).padStart(2, '0')}`;
        this.metaRepeat.classList.add('is-visible');
        this.metaRepeat.classList.toggle('is-blinking', snapshot.blinkRepeatCount);
      } else {
        this.metaRepeat.textContent = '';
        this.metaRepeat.classList.remove('is-visible', 'is-blinking');
      }
    }

    if (this.lastHalfOn !== snapshot.showHalfNotifyIcon) {
      this.iconHalf.classList.toggle('is-on', snapshot.showHalfNotifyIcon);
      this.lastHalfOn = snapshot.showHalfNotifyIcon;
    }
    if (this.lastMuteOn !== snapshot.showMuteIcon) {
      this.iconMute.classList.toggle('is-on', snapshot.showMuteIcon);
      this.lastMuteOn = snapshot.showMuteIcon;
    }

    // クイックトグルボタンのアイコン状態（状態遷移時のみ SVG を差し替え）
    const toggleMode: 'alarming' | 'running' | 'idle' = snapshot.isAlarming
      ? 'alarming'
      : snapshot.isRunning
        ? 'running'
        : 'idle';
    if (this.lastToggleMode !== toggleMode) {
      this.lastToggleMode = toggleMode;
      if (toggleMode === 'alarming') {
        this.btnToggle.innerHTML = LCD_ICONS.stop;
        this.btnToggle.title = 'アラーム停止';
        this.btnToggle.classList.add('is-alarming');
        this.btnToggle.classList.remove('is-running');
      } else if (toggleMode === 'running') {
        this.btnToggle.innerHTML = LCD_ICONS.pause;
        this.btnToggle.title = '一時停止';
        this.btnToggle.classList.add('is-running');
        this.btnToggle.classList.remove('is-alarming');
      } else {
        this.btnToggle.innerHTML = LCD_ICONS.play;
        this.btnToggle.title = 'スタート';
        this.btnToggle.classList.remove('is-running', 'is-alarming');
      }
      this.btnSettings.title = '設定・操作画面を開く';
    }
  }
}
