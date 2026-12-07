import { AlarmKind, VolumeLevel } from '../core/types';

/**
 * Web Audio API を用いてキングジム VBT20 の電子ピエゾブザー風サウンドを合成するエンジン。
 * 外部音声ファイルに依存せず、大・小・消音の3段階を正確に制御する。
 */
const AUDIO_IDLE_SUSPEND_DELAY_MS = 1500;

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private alarmTimerId: number | null = null;
  private suspendTimerId: number | null = null;
  private activeOscillators = new Set<OscillatorNode>();

  private clearSuspendTimer(): void {
    if (this.suspendTimerId !== null) {
      window.clearTimeout(this.suspendTimerId);
      this.suspendTimerId = null;
    }
  }

  private scheduleSuspend(delayMs = AUDIO_IDLE_SUSPEND_DELAY_MS): void {
    this.clearSuspendTimer();
    if (!this.ctx || this.alarmTimerId !== null) return;
    this.suspendTimerId = window.setTimeout(() => {
      this.suspendTimerId = null;
      if (
        this.ctx &&
        this.ctx.state === 'running' &&
        this.activeOscillators.size === 0 &&
        this.alarmTimerId === null
      ) {
        void this.ctx.suspend().catch(() => {
          // ignore
        });
      }
    }, delayMs);
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    this.clearSuspendTimer();
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private gainForVolume(volume: VolumeLevel): number {
    switch (volume) {
      case 'high':
        return 0.24;
      case 'low':
        return 0.06;
      case 'mute':
        return 0;
    }
  }

  private playTone(
    freq: number,
    durationSec: number,
    gainLevel: number,
    delaySec = 0,
    type: OscillatorType = 'square',
  ): void {
    if (gainLevel <= 0) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const start = ctx.currentTime + delaySec;
    const stop = start + durationSec;

    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    // ピエゾブザー特有の澄んだ電子音にするためバンドパス寄りのローパスを軽くかける
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(freq * 2.4, start);

    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(gainLevel, start + 0.008);
    gain.gain.setValueAtTime(gainLevel, Math.max(start + 0.01, stop - 0.012));
    gain.gain.exponentialRampToValueAtTime(0.0001, stop);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    this.activeOscillators.add(osc);
    osc.onended = () => {
      this.activeOscillators.delete(osc);
      osc.disconnect();
      filter.disconnect();
      gain.disconnect();
      if (this.activeOscillators.size === 0 && this.alarmTimerId === null) {
        this.scheduleSuspend();
      }
    };

    osc.start(start);
    osc.stop(stop + 0.01);
  }

  /** ボタン・ダイヤル操作音（「ピッ」） */
  public playButtonBeep(volume: VolumeLevel): void {
    const g = this.gainForVolume(volume) * 0.55;
    this.playTone(3200, 0.032, g, 0, 'sine');
  }

  /** 音量切替時のサンプル音（「ピピッ」） */
  public playVolumeSample(volume: Exclude<VolumeLevel, 'mute'>): void {
    const g = this.gainForVolume(volume);
    this.playTone(2950, 0.06, g, 0, 'square');
    this.playTone(2950, 0.06, g, 0.1, 'square');
  }

  /** 計測半分通知音（「ピピッ」） */
  public playHalfNotify(volume: VolumeLevel): void {
    const g = this.gainForVolume(volume);
    this.playTone(2600, 0.065, g, 0, 'square');
    this.playTone(3100, 0.085, g, 0.11, 'square');
  }

  /** アラーム開始（完了: ピピピピ×約10秒 / フェーズ切替: ピピッ×約3秒） */
  public startAlarm(kind: AlarmKind, durationMs: number, volume: VolumeLevel): void {
    this.stopAlarm();
    const g = this.gainForVolume(volume);
    if (g <= 0) return;

    const triggerBurst = () => {
      if (kind === 'complete') {
        // 典型的なデジタルタイマーの「ピピピピ」パターン (4連ビープ / 1秒周期)
        this.playTone(3000, 0.075, g, 0.0, 'square');
        this.playTone(3000, 0.075, g, 0.11, 'square');
        this.playTone(3000, 0.075, g, 0.22, 'square');
        this.playTone(3000, 0.075, g, 0.33, 'square');
      } else {
        // リピート切替時の少し軽やかな「ピピッ」パターン (2連ビープ / 0.75秒周期)
        this.playTone(2700, 0.08, g, 0.0, 'square');
        this.playTone(3300, 0.09, g, 0.13, 'square');
      }
    };

    triggerBurst();
    const intervalMs = kind === 'complete' ? 1000 : 750;
    const startedAt = performance.now();

    this.alarmTimerId = window.setInterval(() => {
      if (performance.now() - startedAt >= durationMs - 150) {
        this.stopAlarm();
        return;
      }
      triggerBurst();
    }, intervalMs);
  }

  public stopAlarm(): void {
    if (this.alarmTimerId !== null) {
      window.clearInterval(this.alarmTimerId);
      this.alarmTimerId = null;
    }
    for (const osc of this.activeOscillators) {
      try {
        osc.stop();
      } catch {
        // already stopped
      }
    }
    this.activeOscillators.clear();
    this.scheduleSuspend();
  }
}
