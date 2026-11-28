import { SoundEngine } from '../audio/soundEngine';
import { TimerEngine } from '../core/timerEngine';
import { BodyColor, DesktopSettings, TimerSnapshot, VolumeLevel } from '../core/types';
import { BarDisplay } from './barDisplay';
import {
  applyAlwaysOnTop,
  closeApplication,
  loadFullConfig,
  minimizeToTray,
  saveFullConfig,
  sendDesktopNotification,
  setTaskbarFlash,
  showNativeContextMenu,
  subscribeTrayCommands,
} from './desktopBridge';
import { LCD_ICONS } from './icons';
import { RepeatCountDisplay, TimerDigitDisplay } from './sevenSegment';

const ALL_RESET_HOLD_MS = 650;

export class VisualBarTimerApp {
  private engine!: TimerEngine;
  private desktop!: DesktopSettings;
  private readonly sound = new SoundEngine();

  private barDisplay!: BarDisplay;
  private digitDisplay!: TimerDigitDisplay;
  private repeatCountDisplay!: RepeatCountDisplay;

  // DOM 要素参照
  private shellEl!: HTMLElement;
  private btnBrightness!: HTMLButtonElement;
  private btnHalf!: HTMLButtonElement;
  private btnMode!: HTMLButtonElement;
  private btnReset!: HTMLButtonElement;
  private resetHoldBar!: HTMLElement;
  private btnStartStop!: HTMLButtonElement;
  private labelStartStop!: HTMLElement;
  private volButtons!: NodeListOf<HTMLButtonElement>;
  private btnPin!: HTMLButtonElement;
  private btnSettings!: HTMLButtonElement;
  private btnMinimize!: HTMLButtonElement;
  private btnClose!: HTMLButtonElement;
  private dialBtn!: HTMLButtonElement;
  private dialKnurl!: HTMLElement;
  private dialUnitBadge!: HTMLElement;
  private badgeWork!: HTMLElement;
  private badgeBreak!: HTMLElement;
  private lcdIconHalf!: HTMLElement;
  private lcdIconMute!: HTMLElement;
  private modeIndicator!: HTMLElement;
  private statusHint!: HTMLElement;
  private settingsOverlay!: HTMLElement;
  private optColorBlack!: HTMLButtonElement;
  private optColorWhite!: HTMLButtonElement;
  private chkCompact!: HTMLInputElement;
  private chkOntop!: HTMLInputElement;
  private chkOsNotify!: HTMLInputElement;
  private chkFlash!: HTMLInputElement;

  private knurlOffsetPx = 0;
  private saveTimer: number | null = null;
  private resetHoldTimer: number | null = null;
  private resetHoldAnimFrame: number | null = null;
  private resetTriggeredAll = false;
  private lastRendered: TimerSnapshot | null = null;

  public async init(): Promise<void> {
    this.bindDom();
    this.mountStaticIcons();

    const loaded = await loadFullConfig();
    this.desktop = loaded.desktop;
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
    this.render();

    // 100ms間隔でティック更新（単調クロック差分計算のためドリフトなし・低CPU負荷）
    window.setInterval(() => {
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
        prev.blinkTime !== next.blinkTime
      ) {
        this.render(next);
      }
    }, 100);
  }

  private bindDom(): void {
    const q = <T extends HTMLElement>(id: string): T => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Missing required element #${id}`);
      return el as T;
    };

    this.shellEl = q('app');
    this.btnBrightness = q('btn-brightness');
    this.btnHalf = q('btn-half');
    this.btnMode = q('btn-mode');
    this.btnReset = q('btn-reset');
    this.resetHoldBar = q('reset-hold-bar');
    this.btnStartStop = q('btn-start-stop');
    this.labelStartStop = q('label-start-stop');
    this.volButtons = document.querySelectorAll<HTMLButtonElement>('.vbt-vol-opt');
    this.btnPin = q('btn-pin');
    this.btnSettings = q('btn-settings');
    this.btnMinimize = q('btn-minimize');
    this.btnClose = q('btn-close');
    this.dialBtn = q('vbt-dial');
    this.dialKnurl = q('dial-knurl');
    this.dialUnitBadge = q('dial-unit-badge');
    this.badgeWork = q('badge-work');
    this.badgeBreak = q('badge-break');
    this.lcdIconHalf = q('lcd-icon-half');
    this.lcdIconMute = q('lcd-icon-mute');
    this.modeIndicator = q('mode-indicator');
    this.statusHint = q('status-hint');
    this.settingsOverlay = q('settings-overlay');
    this.optColorBlack = q('opt-color-black');
    this.optColorWhite = q('opt-color-white');
    this.chkCompact = q('chk-compact');
    this.chkOntop = q('chk-ontop');
    this.chkOsNotify = q('chk-os-notify');
    this.chkFlash = q('chk-flash');

    this.barDisplay = new BarDisplay(q('bar-container'));
    this.digitDisplay = new TimerDigitDisplay(q('digits-container'));
    this.repeatCountDisplay = new RepeatCountDisplay(q('repeat-count-container'));
  }

  private mountStaticIcons(): void {
    const setHtml = (id: string, html: string) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    };
    setHtml('icon-brightness', LCD_ICONS.brightness);
    setHtml('icon-work', LCD_ICONS.work);
    setHtml('icon-break', LCD_ICONS.break);
    setHtml('icon-half-svg', LCD_ICONS.halfNotify);
    setHtml('icon-mute-svg', LCD_ICONS.mute);
    this.btnPin.innerHTML = LCD_ICONS.pin;
    this.btnSettings.innerHTML = LCD_ICONS.settings;
    this.btnMinimize.innerHTML = LCD_ICONS.minimize;
    this.btnClose.innerHTML = LCD_ICONS.close;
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

  private rotateDialWithFeedback(steps: number): void {
    if (this.engine.rotateDial(steps)) {
      this.knurlOffsetPx = (this.knurlOffsetPx + steps * 4) % 12;
      this.dialKnurl.style.backgroundPositionY = `${this.knurlOffsetPx}px`;
      this.render();
      this.schedulePersist();
    }
  }

  private bindEvents(): void {
    // 明るさ変更（3段階）
    this.btnBrightness.addEventListener('click', () => {
      this.engine.pressBrightness();
      this.render();
      this.schedulePersist();
    });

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
      if (this.engine.pressStartStop()) {
        this.render();
        this.schedulePersist();
      }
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

    // 時間設定ダイヤル（ホイール回転 + ドラッグ回転 + クリック押し込み）
    this.dialBtn.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const dir = e.deltaY < 0 ? 1 : -1;
        this.rotateDialWithFeedback(dir);
      },
      { passive: false },
    );

    // タイマー液晶上でのマウスホイール＆クリックでも直感操作
    const digitsEl = document.getElementById('digits-container');
    if (digitsEl) {
      digitsEl.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          const dir = e.deltaY < 0 ? 1 : -1;
          this.rotateDialWithFeedback(dir);
        },
        { passive: false },
      );
      digitsEl.addEventListener('click', () => {
        if (this.engine.pressDialPush()) {
          this.render();
        }
      });
    }

    let dragStartY = 0;
    let dragAccumPx = 0;
    let didDrag = false;
    let isDraggingDial = false;

    this.dialBtn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      isDraggingDial = true;
      didDrag = false;
      dragStartY = e.clientY;
      dragAccumPx = 0;
      this.dialBtn.setPointerCapture(e.pointerId);
    });

    this.dialBtn.addEventListener('pointermove', (e) => {
      if (!isDraggingDial) return;
      const dy = dragStartY - e.clientY;
      dragStartY = e.clientY;
      dragAccumPx += dy;
      const STEP_PX = 12;
      if (Math.abs(dragAccumPx) >= STEP_PX) {
        const steps = Math.trunc(dragAccumPx / STEP_PX);
        dragAccumPx -= steps * STEP_PX;
        didDrag = true;
        this.rotateDialWithFeedback(steps);
      }
    });

    const endDialPointer = (e: PointerEvent) => {
      if (!isDraggingDial) return;
      isDraggingDial = false;
      if (this.dialBtn.hasPointerCapture(e.pointerId)) {
        this.dialBtn.releasePointerCapture(e.pointerId);
      }
      if (!didDrag) {
        // ドラッグしていなければ押し込み（分⇄秒切替）
        this.dialBtn.classList.add('is-pushed');
        window.setTimeout(() => this.dialBtn.classList.remove('is-pushed'), 120);
        if (this.engine.pressDialPush()) {
          this.render();
        }
      }
    };

    this.dialBtn.addEventListener('pointerup', endDialPointer);
    this.dialBtn.addEventListener('pointercancel', endDialPointer);

    // デスクトップ操作ボタン
    this.btnPin.addEventListener('click', () => this.toggleAlwaysOnTop());
    this.btnSettings.addEventListener('click', () => this.toggleSettingsOverlay());
    this.btnMinimize.addEventListener('click', () => void minimizeToTray());
    this.btnClose.addEventListener('click', () => void closeApplication());

    // 設定オーバーレイ内イベント
    document.getElementById('btn-settings-close')?.addEventListener('click', () => {
      this.settingsOverlay.hidden = true;
    });

    const setBodyColor = (color: BodyColor) => {
      this.desktop.bodyColor = color;
      this.applyDesktopSettingsToDom();
      this.schedulePersist();
    };
    this.optColorBlack.addEventListener('click', () => setBodyColor('black'));
    this.optColorWhite.addEventListener('click', () => setBodyColor('white'));

    this.chkCompact.addEventListener('change', () => {
      this.desktop.compactControls = this.chkCompact.checked;
      this.applyDesktopSettingsToDom();
      this.schedulePersist();
    });

    this.chkOntop.addEventListener('change', () => {
      this.desktop.alwaysOnTop = this.chkOntop.checked;
      void applyAlwaysOnTop(this.desktop.alwaysOnTop);
      this.applyDesktopSettingsToDom();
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

    // クイックプリセット
    const applyNormalPreset = (minutes: number) => {
      if (this.engine.getSnapshot().mode !== 'normal') {
        this.engine.pressMode();
      }
      if (this.engine.setNormalTimeDirectly(minutes * 60)) {
        this.settingsOverlay.hidden = true;
        this.render();
        this.schedulePersist();
      }
    };

    document.getElementById('preset-pomodoro')?.addEventListener('click', () => {
      if (this.engine.applyRepeatPreset(25 * 60, 5 * 60, 4)) {
        this.settingsOverlay.hidden = true;
        this.render();
        this.schedulePersist();
      }
    });
    document.getElementById('preset-60m')?.addEventListener('click', () => applyNormalPreset(60));
    document.getElementById('preset-25m')?.addEventListener('click', () => applyNormalPreset(25));
    document.getElementById('preset-15m')?.addEventListener('click', () => applyNormalPreset(15));

    // 右クリックでネイティブコンテキストメニューを表示
    this.shellEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      void showNativeContextMenu();
    });

    // システムトレイ・ネイティブメニューからのコマンド受信
    subscribeTrayCommands((command) => {
      switch (command) {
        case 'start-stop':
          this.engine.pressStartStop();
          break;
        case 'reset':
          this.engine.pressReset();
          break;
        case 'preset-pomodoro':
          this.engine.applyRepeatPreset(25 * 60, 5 * 60, 4);
          break;
        case 'preset-60m':
          applyNormalPreset(60);
          return;
        case 'preset-15m':
          applyNormalPreset(15);
          return;
        case 'toggle-always-on-top':
          this.toggleAlwaysOnTop();
          return;
        case 'toggle-body-color':
          setBodyColor(this.desktop.bodyColor === 'black' ? 'white' : 'black');
          return;
        case 'toggle-compact':
          this.desktop.compactControls = !this.desktop.compactControls;
          this.applyDesktopSettingsToDom();
          this.schedulePersist();
          return;
      }
      this.render();
      this.schedulePersist();
    });

    // キーボードショートカット
    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.key === 'Escape' && !this.settingsOverlay.hidden) {
        this.settingsOverlay.hidden = true;
        return;
      }

      switch (e.key) {
        case ' ':
        case 'Enter':
          e.preventDefault();
          if (this.engine.pressStartStop()) {
            this.render();
            this.schedulePersist();
          }
          break;
        case 'ArrowUp':
        case '+':
        case '=':
          e.preventDefault();
          this.rotateDialWithFeedback(1);
          break;
        case 'ArrowDown':
        case '-':
          e.preventDefault();
          this.rotateDialWithFeedback(-1);
          break;
        case 'ArrowLeft':
        case 'ArrowRight':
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
        case 'b':
        case 'B':
          e.preventDefault();
          this.engine.pressBrightness();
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
    this.schedulePersist();
  }

  private toggleSettingsOverlay(): void {
    this.settingsOverlay.hidden = !this.settingsOverlay.hidden;
  }

  private applyDesktopSettingsToDom(): void {
    this.shellEl.dataset.bodyColor = this.desktop.bodyColor;
    this.shellEl.classList.toggle('is-compact', this.desktop.compactControls);
    this.btnPin.classList.toggle('is-pinned', this.desktop.alwaysOnTop);

    this.optColorBlack.classList.toggle('is-selected', this.desktop.bodyColor === 'black');
    this.optColorWhite.classList.toggle('is-selected', this.desktop.bodyColor === 'white');
    this.chkCompact.checked = this.desktop.compactControls;
    this.chkOntop.checked = this.desktop.alwaysOnTop;
    this.chkOsNotify.checked = this.desktop.osNotification;
    this.chkFlash.checked = this.desktop.flashTaskbar;
  }

  private render(snapshot?: TimerSnapshot): void {
    const snap = snapshot ?? this.engine.getSnapshot();
    this.lastRendered = snap;

    // 明るさ反映
    this.shellEl.dataset.brightness = String(snap.brightness);

    // 4色20目盛りバー
    this.barDisplay.update(snap.litBars);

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

    // ダイヤル表示バッジ
    if (snap.state === 'repeat-set-count') {
      this.dialUnitBadge.textContent = '回';
    } else if (snap.activeDialUnit === 'minutes') {
      this.dialUnitBadge.textContent = '分';
    } else {
      this.dialUnitBadge.textContent = '秒';
    }
  }
}
