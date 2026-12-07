import { SoundEngine } from '../audio/soundEngine';
import {
  BAR_DISPLAY_PRIMARY_VALUE,
  buildBarDisplaySelectOptions,
  parseBarDisplaySelectValue,
} from '../core/displayUtils';
import { TimerEngine } from '../core/timerEngine';
import {
  BarPosition,
  BodyColor,
  DesktopSettings,
  DisplayInfo,
  OverlaySyncPayload,
  TimerSnapshot,
  VolumeLevel,
} from '../core/types';
import { BarDisplay } from './barDisplay';
import {
  applyAlwaysOnTop,
  applyBarDisplay,
  applyBarPosition,
  applyBarThickness,
  broadcastOverlayState,
  closeApplication,
  getAvailableDisplays,
  hideControlWindow,
  isElectronEnv,
  loadFullConfig,
  openControlWindow,
  resetTimerWindowPosition,
  saveFullConfig,
  sendDesktopNotification,
  setTaskbarFlash,
  showNativeContextMenu,
  subscribeControlVisibility,
  subscribeDisplaysChanged,
  subscribeTrayCommands,
} from './desktopBridge';
import { LCD_ICONS } from './icons';
import { RepeatCountDisplay, TimerDigitDisplay } from './sevenSegment';

const ALL_RESET_HOLD_MS = 650;
const TICK_INTERVAL_MS = 100;

export interface VisualBarTimerAppOptions {
  onStateSync?: (payload: OverlaySyncPayload) => void;
  onResetTimerPosition?: () => void;
}

export class VisualBarTimerApp {
  private readonly options: VisualBarTimerAppOptions;
  private engine!: TimerEngine;
  private desktop!: DesktopSettings;
  private availableDisplays: DisplayInfo[] = [];
  private readonly sound = new SoundEngine();

  private barDisplay!: BarDisplay;
  private digitDisplay!: TimerDigitDisplay;
  private repeatCountDisplay!: RepeatCountDisplay;

  // DOM 要素参照
  private shellEl!: HTMLElement;
  private btnHalf!: HTMLButtonElement;
  private btnMode!: HTMLButtonElement;
  private btnReset!: HTMLButtonElement;
  private resetHoldBar!: HTMLElement;
  private btnStartStop!: HTMLButtonElement;
  private labelStartStop!: HTMLElement;
  private volButtons!: NodeListOf<HTMLButtonElement>;
  private btnPin!: HTMLButtonElement;
  private btnHide!: HTMLButtonElement;
  private btnClose!: HTMLButtonElement;
  private stepButtons!: NodeListOf<HTMLButtonElement>;
  private badgeWork!: HTMLElement;
  private badgeBreak!: HTMLElement;
  private lcdIconHalf!: HTMLElement;
  private lcdIconMute!: HTMLElement;
  private modeIndicator!: HTMLElement;
  private statusHint!: HTMLElement;
  private optColorBlack!: HTMLButtonElement;
  private optColorWhite!: HTMLButtonElement;
  private optBarTop!: HTMLButtonElement;
  private optBarBottom!: HTMLButtonElement;
  private selectBarDisplay!: HTMLSelectElement;
  private rangeBarThickness!: HTMLInputElement;
  private valBarThickness!: HTMLElement;
  private rangeBarOpacity!: HTMLInputElement;
  private valBarOpacity!: HTMLElement;
  private rangeTimerOpacity!: HTMLInputElement;
  private valTimerOpacity!: HTMLElement;
  private chkOntop!: HTMLInputElement;
  private chkAutoHide!: HTMLInputElement;
  private chkOsNotify!: HTMLInputElement;
  private chkFlash!: HTMLInputElement;
  private btnResetTimerPos!: HTMLButtonElement;

  private saveTimer: number | null = null;
  private tickTimer: number | null = null;
  private resetHoldTimer: number | null = null;
  private resetHoldAnimFrame: number | null = null;
  private resetTriggeredAll = false;
  private isControlVisible = true;
  private lastRendered: TimerSnapshot | null = null;

  constructor(options: VisualBarTimerAppOptions = {}) {
    this.options = options;
  }

  public async init(): Promise<void> {
    this.bindDom();
    this.mountStaticIcons();

    const [loaded, displays] = await Promise.all([loadFullConfig(), getAvailableDisplays()]);
    this.desktop = loaded.desktop;
    this.availableDisplays = displays;
    this.engine = new TimerEngine(loaded.timer);

    this.engine.subscribe((event) => {
      const snap = this.engine.getSnapshot();
      switch (event.type) {
        case 'button-beep':
          this.sound.playButtonBeep(snap.volume);
          break;
        case 'volume-sample':
          this.sound.playVolumeSample(event.volume);
          break;
        case 'half-notify':
          this.sound.playHalfNotify(snap.volume);
          break;
        case 'alarm-start':
          this.sound.startAlarm(event.kind, event.durationMs, snap.volume);
          if (this.desktop.osNotification) {
            void sendDesktopNotification(event.title, event.body);
          }
          if (this.desktop.flashTaskbar && event.kind === 'complete') {
            void setTaskbarFlash(true);
          }
          break;
        case 'alarm-stop':
          this.sound.stopAlarm();
          void setTaskbarFlash(false);
          break;
      }
    });

    this.bindEvents();
    this.applyDesktopSettingsToDom();
    void applyAlwaysOnTop(this.desktop.alwaysOnTop);
    void applyBarPosition(this.desktop.barPosition);
    void applyBarDisplay(this.desktop.barDisplayId);
    void applyBarThickness(this.desktop.barThickness);
    this.render();
  }

  private syncTickLoop(shouldRun: boolean): void {
    if (shouldRun) {
      if (this.tickTimer !== null) return;
      // 計測中・アラーム中のみ 100ms 間隔でティック更新（停止・待機中は完全停止して省CPU化）
      this.tickTimer = window.setInterval(() => {
        this.engine.tick();
        const next = this.engine.getSnapshot();
        const prev = this.lastRendered;
        if (
          !prev ||
          prev.state !== next.state ||
          prev.displayMinutes !== next.displayMinutes ||
          prev.displaySeconds !== next.displaySeconds ||
          prev.litBars !== next.litBars ||
          prev.displayRepeatCount !== next.displayRepeatCount ||
          prev.repeatIcon !== next.repeatIcon ||
          prev.blinkTime !== next.blinkTime ||
          prev.isRunning !== next.isRunning ||
          prev.isAlarming !== next.isAlarming
        ) {
          this.render(next);
        }
      }, TICK_INTERVAL_MS);
    } else if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private setControlVisible(visible: boolean): void {
    if (this.isControlVisible === visible) return;
    this.isControlVisible = visible;
    this.barDisplay.setPaused(!visible);
    if (visible) {
      this.render(undefined, { skipBroadcast: true });
    }
  }

  public showControlPanel(): void {
    if (isElectronEnv()) {
      void openControlWindow();
    } else {
      this.shellEl.classList.remove('is-panel-hidden');
      this.setControlVisible(true);
    }
  }

  public hideControlPanel(): void {
    if (isElectronEnv()) {
      void hideControlWindow();
    } else {
      this.shellEl.classList.add('is-panel-hidden');
      this.setControlVisible(false);
    }
  }

  public handleCommand(command: string): void {
    const applyNormalPreset = (minutes: number) => {
      if (this.engine.getSnapshot().mode !== 'normal') {
        this.engine.pressMode();
      }
      if (this.engine.setNormalTimeDirectly(minutes * 60)) {
        this.render();
        this.schedulePersist();
      }
    };

    switch (command) {
      case 'start-stop':
        this.triggerStartStop();
        return;
      case 'reset':
        if (this.engine.pressReset()) {
          this.render();
          this.schedulePersist();
        }
        return;
      case 'preset-pomodoro':
        if (this.engine.applyRepeatPreset(25 * 60, 5 * 60, 4)) {
          this.render();
          this.schedulePersist();
        }
        return;
      case 'preset-60m':
        applyNormalPreset(60);
        return;
      case 'preset-25m':
        applyNormalPreset(25);
        return;
      case 'preset-15m':
        applyNormalPreset(15);
        return;
      case 'toggle-always-on-top':
        this.toggleAlwaysOnTop();
        return;
      case 'toggle-bar-position':
        this.setBarPosition(this.desktop.barPosition === 'top' ? 'bottom' : 'top');
        return;
      case 'toggle-body-color':
        this.setBodyColor(this.desktop.bodyColor === 'black' ? 'white' : 'black');
        return;
      case 'open-settings':
        this.showControlPanel();
        return;
    }

    if (command.startsWith('set-bar-display:')) {
      const value = command.slice('set-bar-display:'.length);
      this.setBarDisplay(parseBarDisplaySelectValue(value));
    }
  }

  private bindDom(): void {
    const q = <T extends HTMLElement>(id: string): T => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Missing required element #${id}`);
      return el as T;
    };

    this.shellEl = q('app');
    this.btnHalf = q('btn-half');
    this.btnMode = q('btn-mode');
    this.btnReset = q('btn-reset');
    this.resetHoldBar = q('reset-hold-bar');
    this.btnStartStop = q('btn-start-stop');
    this.labelStartStop = q('label-start-stop');
    this.volButtons = document.querySelectorAll<HTMLButtonElement>('.vbt-vol-opt');
    this.btnPin = q('btn-pin');
    this.btnHide = q('btn-hide');
    this.btnClose = q('btn-close');
    this.stepButtons = document.querySelectorAll<HTMLButtonElement>('.vbt-step-btn');
    this.badgeWork = q('badge-work');
    this.badgeBreak = q('badge-break');
    this.lcdIconHalf = q('lcd-icon-half');
    this.lcdIconMute = q('lcd-icon-mute');
    this.modeIndicator = q('mode-indicator');
    this.statusHint = q('status-hint');
    this.optColorBlack = q('opt-color-black');
    this.optColorWhite = q('opt-color-white');
    this.optBarTop = q('opt-bar-top');
    this.optBarBottom = q('opt-bar-bottom');
    this.selectBarDisplay = q('select-bar-display');
    this.rangeBarThickness = q('range-bar-thickness');
    this.valBarThickness = q('val-bar-thickness');
    this.rangeBarOpacity = q('range-bar-opacity');
    this.valBarOpacity = q('val-bar-opacity');
    this.rangeTimerOpacity = q('range-timer-opacity');
    this.valTimerOpacity = q('val-timer-opacity');
    this.chkOntop = q('chk-ontop');
    this.chkAutoHide = q('chk-autohide');
    this.chkOsNotify = q('chk-os-notify');
    this.chkFlash = q('chk-flash');
    this.btnResetTimerPos = q('btn-reset-timer-pos');

    this.barDisplay = new BarDisplay(q('bar-container'));
    this.digitDisplay = new TimerDigitDisplay(q('digits-container'), (unit) => {
      if (this.engine.setDialUnit(unit)) {
        this.render();
      }
    });
    this.repeatCountDisplay = new RepeatCountDisplay(q('repeat-count-container'));
  }

  private mountStaticIcons(): void {
    const setHtml = (id: string, html: string) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    };
    setHtml('icon-work', LCD_ICONS.work);
    setHtml('icon-break', LCD_ICONS.break);
    setHtml('icon-half-svg', LCD_ICONS.halfNotify);
    setHtml('icon-mute-svg', LCD_ICONS.mute);
    this.btnPin.innerHTML = LCD_ICONS.pin;
    this.btnHide.innerHTML = LCD_ICONS.close;
    this.btnClose.innerHTML = LCD_ICONS.power;
  }

  private schedulePersist(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => {
      void saveFullConfig({
        timer: this.engine.getPersistedState(),
        desktop: this.desktop,
      });
    }, 200);
  }

  private adjustWithFeedback(delta: number): void {
    if (this.engine.adjustByDelta(delta)) {
      this.render();
      this.schedulePersist();
    }
  }

  private setBodyColor(color: BodyColor): void {
    this.desktop.bodyColor = color;
    this.applyDesktopSettingsToDom();
    this.render();
    this.schedulePersist();
  }

  private setBarPosition(position: BarPosition): void {
    this.desktop.barPosition = position;
    void applyBarPosition(position);
    this.applyDesktopSettingsToDom();
    this.render();
    this.schedulePersist();
  }

  private setBarDisplay(displayId: number | null): void {
    this.desktop.barDisplayId = displayId;
    void applyBarDisplay(displayId);
    this.renderDisplaySelectOptions();
    this.render();
    this.schedulePersist();
  }

  private renderDisplaySelectOptions(): void {
    const options = buildBarDisplaySelectOptions(
      this.availableDisplays,
      this.desktop.barDisplayId,
    );
    const fragment = document.createDocumentFragment();
    for (const item of options) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      fragment.appendChild(opt);
    }
    this.selectBarDisplay.replaceChildren(fragment);

    const targetValue =
      this.desktop.barDisplayId === null
        ? BAR_DISPLAY_PRIMARY_VALUE
        : String(this.desktop.barDisplayId);
    this.selectBarDisplay.value = targetValue;
    const selectedOpt = this.selectBarDisplay.selectedOptions[0];
    this.selectBarDisplay.title = selectedOpt
      ? `バー表示先: ${selectedOpt.textContent}`
      : 'バーを表示するディスプレイを選択';
  }

  private triggerStartStop(): void {
    const wasRunning = this.engine.getSnapshot().isRunning;
    if (this.engine.pressStartStop()) {
      const next = this.engine.getSnapshot();
      this.render(next);
      this.schedulePersist();
      if (
        !wasRunning &&
        next.isRunning &&
        !next.isAlarming &&
        this.desktop.autoHideControlOnStart
      ) {
        this.hideControlPanel();
      }
    }
  }

  private bindEvents(): void {
    // 計測半分通知 ON/OFF
    this.btnHalf.addEventListener('click', () => {
      this.engine.pressHalfNotify();
      this.render();
      this.schedulePersist();
    });

    // モード切替
    this.btnMode.addEventListener('click', () => {
      if (this.engine.pressMode()) {
        this.render();
        this.schedulePersist();
      }
    });

    // スタート / ストップ / 決定
    this.btnStartStop.addEventListener('click', () => {
      this.triggerStartStop();
    });

    // リセット（短押し＝リセット / 長押し＝オールリセット）
    const cancelHold = () => {
      if (this.resetHoldTimer !== null) {
        window.clearTimeout(this.resetHoldTimer);
        this.resetHoldTimer = null;
      }
      if (this.resetHoldAnimFrame !== null) {
        window.cancelAnimationFrame(this.resetHoldAnimFrame);
        this.resetHoldAnimFrame = null;
      }
      this.resetHoldBar.style.width = '0%';
    };

    this.btnReset.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.resetTriggeredAll = false;
      const startAt = performance.now();

      const updateProgress = () => {
        const ratio = Math.min(1, (performance.now() - startAt) / ALL_RESET_HOLD_MS);
        this.resetHoldBar.style.width = `${Math.round(ratio * 100)}%`;
        if (ratio < 1 && this.resetHoldTimer !== null) {
          this.resetHoldAnimFrame = window.requestAnimationFrame(updateProgress);
        }
      };
      this.resetHoldAnimFrame = window.requestAnimationFrame(updateProgress);

      this.resetHoldTimer = window.setTimeout(() => {
        this.resetTriggeredAll = true;
        cancelHold();
        if (this.engine.pressAllReset()) {
          this.render();
          this.schedulePersist();
        }
      }, ALL_RESET_HOLD_MS);
    });

    this.btnReset.addEventListener('pointerup', () => {
      const wasHolding = this.resetHoldTimer !== null;
      cancelHold();
      if (wasHolding && !this.resetTriggeredAll) {
        if (this.engine.pressReset()) {
          this.render();
          this.schedulePersist();
        }
      }
    });

    this.btnReset.addEventListener('pointerleave', cancelHold);
    this.btnReset.addEventListener('pointercancel', cancelHold);

    // 音量3段階スイッチ
    this.volButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const vol = btn.dataset.vol as VolumeLevel;
        this.engine.setVolume(vol);
        this.render();
        this.schedulePersist();
      });
    });

    // 右側面 縦4ボタン (+10 / -10 / +1 / -1) — クリック＋押しっぱなし連続増減対応
    this.stepButtons.forEach((btn) => {
      const delta = Number(btn.dataset.delta ?? '0');
      let holdDelayTimer: number | null = null;
      let holdRepeatTimer: number | null = null;

      const stopHold = () => {
        if (holdDelayTimer !== null) {
          window.clearTimeout(holdDelayTimer);
          holdDelayTimer = null;
        }
        if (holdRepeatTimer !== null) {
          window.clearInterval(holdRepeatTimer);
          holdRepeatTimer = null;
        }
      };

      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || btn.disabled) return;
        this.adjustWithFeedback(delta);
        stopHold();
        holdDelayTimer = window.setTimeout(() => {
          holdRepeatTimer = window.setInterval(() => {
            if (btn.disabled) {
              stopHold();
              return;
            }
            this.adjustWithFeedback(delta);
          }, 90);
        }, 360);
      });

      btn.addEventListener('pointerup', stopHold);
      btn.addEventListener('pointerleave', stopHold);
      btn.addEventListener('pointercancel', stopHold);
    });

    // タイマー液晶上でのマウスホイールでも補助的に ±1 調整可能
    const digitsEl = document.getElementById('digits-container');
    if (digitsEl) {
      digitsEl.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          const dir = e.deltaY < 0 ? 1 : -1;
          this.adjustWithFeedback(e.shiftKey ? dir * 10 : dir);
        },
        { passive: false },
      );
    }

    // ウィンドウ操作ボタン
    this.btnPin.addEventListener('click', () => this.toggleAlwaysOnTop());
    this.btnHide.addEventListener('click', () => this.hideControlPanel());
    this.btnClose.addEventListener('click', () => void closeApplication());

    // 設定項目
    this.optColorBlack.addEventListener('click', () => this.setBodyColor('black'));
    this.optColorWhite.addEventListener('click', () => this.setBodyColor('white'));
    this.optBarTop.addEventListener('click', () => this.setBarPosition('top'));
    this.optBarBottom.addEventListener('click', () => this.setBarPosition('bottom'));
    this.selectBarDisplay.addEventListener('change', () => {
      const nextDisplayId = parseBarDisplaySelectValue(this.selectBarDisplay.value);
      this.setBarDisplay(nextDisplayId);
    });

    this.rangeBarThickness.addEventListener('input', () => {
      const px = Math.max(4, Math.min(32, Math.round(Number(this.rangeBarThickness.value))));
      this.desktop.barThickness = px;
      this.valBarThickness.textContent = `${px}px`;
      void applyBarThickness(px);
      this.render();
      this.schedulePersist();
    });

    this.rangeBarOpacity.addEventListener('input', () => {
      const pct = Number(this.rangeBarOpacity.value);
      this.desktop.barOpacity = Math.max(0.15, Math.min(1, pct / 100));
      this.valBarOpacity.textContent = `${Math.round(this.desktop.barOpacity * 100)}%`;
      this.render();
      this.schedulePersist();
    });

    this.rangeTimerOpacity.addEventListener('input', () => {
      const pct = Number(this.rangeTimerOpacity.value);
      this.desktop.timerOpacity = Math.max(0.15, Math.min(1, pct / 100));
      this.valTimerOpacity.textContent = `${Math.round(this.desktop.timerOpacity * 100)}%`;
      this.render();
      this.schedulePersist();
    });

    this.chkOntop.addEventListener('change', () => {
      this.desktop.alwaysOnTop = this.chkOntop.checked;
      void applyAlwaysOnTop(this.desktop.alwaysOnTop);
      this.applyDesktopSettingsToDom();
      this.render();
      this.schedulePersist();
    });

    this.chkAutoHide.addEventListener('change', () => {
      this.desktop.autoHideControlOnStart = this.chkAutoHide.checked;
      this.schedulePersist();
    });

    this.chkOsNotify.addEventListener('change', () => {
      this.desktop.osNotification = this.chkOsNotify.checked;
      this.schedulePersist();
    });

    this.chkFlash.addEventListener('change', () => {
      this.desktop.flashTaskbar = this.chkFlash.checked;
      this.schedulePersist();
    });

    this.btnResetTimerPos.addEventListener('click', () => {
      void resetTimerWindowPosition();
      this.options.onResetTimerPosition?.();
    });

    // クイックプリセット
    document.getElementById('preset-pomodoro')?.addEventListener('click', () => {
      this.handleCommand('preset-pomodoro');
    });
    document.getElementById('preset-60m')?.addEventListener('click', () => {
      this.handleCommand('preset-60m');
    });
    document.getElementById('preset-25m')?.addEventListener('click', () => {
      this.handleCommand('preset-25m');
    });
    document.getElementById('preset-15m')?.addEventListener('click', () => {
      this.handleCommand('preset-15m');
    });

    // 右クリックでネイティブコンテキストメニューを表示
    this.shellEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      void showNativeContextMenu();
    });

    // システムトレイ・オーバーレイ・ネイティブメニューからのコマンド受信
    subscribeTrayCommands((command) => {
      this.handleCommand(command);
    });

    // モニター接続・切断・解像度変更時にディスプレイ一覧を自動更新
    subscribeDisplaysChanged((displays) => {
      this.availableDisplays = displays;
      this.renderDisplaySelectOptions();
    });

    // 設定ウィンドウの表示/非表示に連動して非表示中のDOM・バー描画を停止
    subscribeControlVisibility((visible) => {
      this.setControlVisible(visible);
    });
    document.addEventListener('visibilitychange', () => {
      if (!isElectronEnv()) {
        this.setControlVisible(!document.hidden && !this.shellEl.classList.contains('is-panel-hidden'));
      }
    });

    // キーボードショートカット
    window.addEventListener('keydown', (e) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }

      switch (e.key) {
        case 'Escape':
          this.hideControlPanel();
          break;
        case ' ':
        case 'Enter':
          e.preventDefault();
          this.triggerStartStop();
          break;
        case 'ArrowUp':
        case '+':
        case '=':
          e.preventDefault();
          this.adjustWithFeedback(e.shiftKey ? 10 : 1);
          break;
        case 'ArrowDown':
        case '-':
          e.preventDefault();
          this.adjustWithFeedback(e.shiftKey ? -10 : -1);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (this.engine.setDialUnit('minutes')) {
            this.render();
          }
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (this.engine.setDialUnit('seconds')) {
            this.render();
          }
          break;
        case 'Tab':
          e.preventDefault();
          if (this.engine.pressDialPush()) {
            this.render();
          }
          break;
        case 'r':
        case 'R':
          e.preventDefault();
          if (e.shiftKey) {
            if (this.engine.pressAllReset()) {
              this.render();
              this.schedulePersist();
            }
          } else if (this.engine.pressReset()) {
            this.render();
            this.schedulePersist();
          }
          break;
        case 'm':
        case 'M':
          e.preventDefault();
          if (this.engine.pressMode()) {
            this.render();
            this.schedulePersist();
          }
          break;
        case 'h':
        case 'H':
          e.preventDefault();
          this.engine.pressHalfNotify();
          this.render();
          this.schedulePersist();
          break;
        case 'v':
        case 'V':
          e.preventDefault();
          this.engine.cycleVolume();
          this.render();
          this.schedulePersist();
          break;
        case 't':
        case 'T':
          e.preventDefault();
          this.toggleAlwaysOnTop();
          break;
      }
    });
  }

  private toggleAlwaysOnTop(): void {
    this.desktop.alwaysOnTop = !this.desktop.alwaysOnTop;
    void applyAlwaysOnTop(this.desktop.alwaysOnTop);
    this.applyDesktopSettingsToDom();
    this.render();
    this.schedulePersist();
  }

  private applyDesktopSettingsToDom(): void {
    this.shellEl.dataset.bodyColor = this.desktop.bodyColor;
    this.btnPin.classList.toggle('is-pinned', this.desktop.alwaysOnTop);

    this.optColorBlack.classList.toggle('is-selected', this.desktop.bodyColor === 'black');
    this.optColorWhite.classList.toggle('is-selected', this.desktop.bodyColor === 'white');
    this.optBarTop.classList.toggle('is-selected', this.desktop.barPosition === 'top');
    this.optBarBottom.classList.toggle('is-selected', this.desktop.barPosition === 'bottom');
    this.renderDisplaySelectOptions();

    const barPx = Math.round(this.desktop.barThickness);
    this.rangeBarThickness.value = String(barPx);
    this.valBarThickness.textContent = `${barPx}px`;

    const barPct = Math.round(this.desktop.barOpacity * 100);
    this.rangeBarOpacity.value = String(barPct);
    this.valBarOpacity.textContent = `${barPct}%`;

    const timerPct = Math.round(this.desktop.timerOpacity * 100);
    this.rangeTimerOpacity.value = String(timerPct);
    this.valTimerOpacity.textContent = `${timerPct}%`;

    this.chkOntop.checked = this.desktop.alwaysOnTop;
    this.chkAutoHide.checked = Boolean(this.desktop.autoHideControlOnStart);
    this.chkOsNotify.checked = this.desktop.osNotification;
    this.chkFlash.checked = this.desktop.flashTaskbar;
  }

  private render(
    snapshot?: TimerSnapshot,
    options: { skipBroadcast?: boolean } = {},
  ): void {
    const snap = snapshot ?? this.engine.getSnapshot();
    const syncedAtEpochMs = Date.now();
    this.lastRendered = snap;
    this.syncTickLoop(snap.isRunning);

    // 設定画面が非表示の間は設定画面側の DOM 更新・プレビューバー描画をスキップする
    if (this.isControlVisible) {
      // 設定画面内のプレビューバー
      this.barDisplay.sync(snap, syncedAtEpochMs);

      // 5桁タイマー液晶＆リピート数
      this.digitDisplay.update(
        snap.displayMinutes,
        snap.displaySeconds,
        snap.activeDialUnit,
        snap.blinkTime,
      );
      this.repeatCountDisplay.update(snap.displayRepeatCount, snap.blinkRepeatCount);

      // 作業・休憩アイコン
      this.badgeWork.classList.toggle('is-on', snap.repeatIcon === 'work');
      this.badgeBreak.classList.toggle('is-on', snap.repeatIcon === 'break');

      // 状態アイコン（計測半分通知・消音）
      this.lcdIconHalf.classList.toggle('is-on', snap.showHalfNotifyIcon);
      this.lcdIconMute.classList.toggle('is-on', snap.showMuteIcon);

      // モード表示・ステータスヒント
      this.modeIndicator.textContent = snap.mode === 'normal' ? '通常計測' : 'リピート計測';
      this.statusHint.textContent = snap.statusLabel;

      // ボタン状態更新
      this.btnHalf.classList.toggle('is-active', snap.halfNotifyEnabled);
      this.btnMode.disabled = !snap.canSwitchMode;

      // スタート/ストップ/決定ボタンの文言と色
      let primaryLabel = 'スタート';
      if (snap.isAlarming) {
        primaryLabel = '停止';
      } else if (
        snap.state === 'repeat-set-work' ||
        snap.state === 'repeat-set-break' ||
        snap.state === 'repeat-set-count'
      ) {
        primaryLabel = '決定';
      } else if (snap.isRunning) {
        primaryLabel = 'ストップ';
      }
      this.labelStartStop.textContent = primaryLabel;
      this.btnStartStop.classList.toggle('is-running', snap.isRunning && !snap.isAlarming);
      this.btnStartStop.classList.toggle('is-alarming', snap.isAlarming);

      // 音量スイッチ選択状態
      this.volButtons.forEach((btn) => {
        btn.classList.toggle('is-selected', btn.dataset.vol === snap.volume);
      });

      // 右側面 4ボタン (+10 / -10 / +1 / -1) の有効・無効とツールチップ更新
      const unitLabel =
        snap.state === 'repeat-set-count'
          ? '回'
          : snap.activeDialUnit === 'seconds'
            ? '秒'
            : '分';
      this.stepButtons.forEach((btn) => {
        btn.disabled = !snap.canAdjust;
        const d = Number(btn.dataset.delta ?? '0');
        const sign = d > 0 ? `+${d}` : String(d);
        btn.title = `${sign}${unitLabel}`;
      });
    } else {
      // 最新スナップショットだけ保持しておき、再表示時に即座に反映できるようにする
      this.barDisplay.sync(snap, syncedAtEpochMs);
    }

    if (!options.skipBroadcast) {
      // バー＆時間オーバーレイへリアルタイム同期
      const payload: OverlaySyncPayload = {
        snapshot: snap,
        desktop: { ...this.desktop },
        syncedAtEpochMs,
      };
      broadcastOverlayState(payload);
      this.options.onStateSync?.(payload);
    }
  }
}
