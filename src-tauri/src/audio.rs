use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;

use crate::types::{AlarmKind, VolumeLevel};

const SAMPLE_RATE: u32 = 44_100;

#[derive(Debug, Clone, Copy)]
enum WaveShape {
    Sine,
    SquareFiltered,
}

#[derive(Debug, Clone, Copy)]
struct ToneSpec {
    freq: f32,
    duration_sec: f32,
    gain: f32,
    delay_sec: f32,
    shape: WaveShape,
}

enum AudioCmd {
    PlayTones { tones: Vec<ToneSpec> },
    StartAlarm {
        kind: AlarmKind,
        duration_ms: u64,
        gain: f32,
        gen: u64,
    },
}

pub struct SoundEngine {
    tx: mpsc::Sender<AudioCmd>,
    alarm_gen: Arc<AtomicU64>,
}

impl SoundEngine {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<AudioCmd>();
        let alarm_gen = Arc::new(AtomicU64::new(0));
        let worker_gen = Arc::clone(&alarm_gen);

        let _ = thread::Builder::new()
            .name("vbt-audio".into())
            .spawn(move || {
                audio_worker_loop(rx, worker_gen);
            });

        Self { tx, alarm_gen }
    }

    fn gain_for_volume(volume: VolumeLevel) -> f32 {
        match volume {
            VolumeLevel::High => 0.24,
            VolumeLevel::Low => 0.06,
            VolumeLevel::Mute => 0.0,
        }
    }

    pub fn play_button_beep(&self, volume: VolumeLevel) {
        let g = Self::gain_for_volume(volume) * 0.55;
        if g <= 0.0 {
            return;
        }
        let _ = self.tx.send(AudioCmd::PlayTones {
            tones: vec![ToneSpec {
                freq: 3200.0,
                duration_sec: 0.032,
                gain: g,
                delay_sec: 0.0,
                shape: WaveShape::Sine,
            }],
        });
    }

    pub fn play_volume_sample(&self, volume: VolumeLevel) {
        let g = Self::gain_for_volume(volume);
        if g <= 0.0 {
            return;
        }
        let _ = self.tx.send(AudioCmd::PlayTones {
            tones: vec![
                ToneSpec {
                    freq: 2950.0,
                    duration_sec: 0.06,
                    gain: g,
                    delay_sec: 0.0,
                    shape: WaveShape::SquareFiltered,
                },
                ToneSpec {
                    freq: 2950.0,
                    duration_sec: 0.06,
                    gain: g,
                    delay_sec: 0.10,
                    shape: WaveShape::SquareFiltered,
                },
            ],
        });
    }

    pub fn play_half_notify(&self, volume: VolumeLevel) {
        let g = Self::gain_for_volume(volume);
        if g <= 0.0 {
            return;
        }
        let _ = self.tx.send(AudioCmd::PlayTones {
            tones: vec![
                ToneSpec {
                    freq: 2600.0,
                    duration_sec: 0.065,
                    gain: g,
                    delay_sec: 0.0,
                    shape: WaveShape::SquareFiltered,
                },
                ToneSpec {
                    freq: 3100.0,
                    duration_sec: 0.085,
                    gain: g,
                    delay_sec: 0.11,
                    shape: WaveShape::SquareFiltered,
                },
            ],
        });
    }

    pub fn start_alarm(&self, kind: AlarmKind, duration_ms: u64, volume: VolumeLevel) {
        let next_gen = self.alarm_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let g = Self::gain_for_volume(volume);
        if g <= 0.0 {
            return;
        }
        let _ = self.tx.send(AudioCmd::StartAlarm {
            kind,
            duration_ms,
            gain: g,
            gen: next_gen,
        });
    }

    pub fn stop_alarm(&self) {
        self.alarm_gen.fetch_add(1, Ordering::SeqCst);
    }
}

impl Default for SoundEngine {
    fn default() -> Self {
        Self::new()
    }
}

fn synthesize_tones_pcm(tones: &[ToneSpec], min_total_sec: f32) -> Vec<i16> {
    let mut max_end = min_total_sec;
    for t in tones {
        let end = t.delay_sec + t.duration_sec + 0.01;
        if end > max_end {
            max_end = end;
        }
    }
    let total_samples = ((max_end * SAMPLE_RATE as f32).ceil() as usize).max(1);
    let mut mix = vec![0.0f32; total_samples];

    for t in tones {
        let start_idx = (t.delay_sec * SAMPLE_RATE as f32).round() as usize;
        let dur_samples = ((t.duration_sec * SAMPLE_RATE as f32).round() as usize).max(1);
        let attack = ((0.006 * SAMPLE_RATE as f32) as usize).max(1);
        let release = ((0.010 * SAMPLE_RATE as f32) as usize).max(1);

        // Simple 1-pole low-pass coefficient approximating cutoff = freq * 2.4
        let cutoff = (t.freq * 2.4).min(SAMPLE_RATE as f32 * 0.45);
        let rc = 1.0 / (2.0 * std::f32::consts::PI * cutoff);
        let dt = 1.0 / SAMPLE_RATE as f32;
        let alpha = dt / (rc + dt);
        let mut lp_state = 0.0f32;

        for i in 0..dur_samples {
            let idx = start_idx + i;
            if idx >= total_samples {
                break;
            }
            let time = i as f32 / SAMPLE_RATE as f32;
            let phase = (time * t.freq * 2.0 * std::f32::consts::PI).sin();
            let raw = match t.shape {
                WaveShape::Sine => phase,
                WaveShape::SquareFiltered => {
                    let sq = if phase >= 0.0 { 1.0 } else { -1.0 };
                    lp_state += alpha * (sq - lp_state);
                    lp_state
                }
            };

            let env = if i < attack {
                i as f32 / attack as f32
            } else if i + release > dur_samples {
                (dur_samples - i) as f32 / release as f32
            } else {
                1.0
            };

            mix[idx] += raw * t.gain * env;
        }
    }

    mix.into_iter()
        .map(|s| (s.clamp(-0.98, 0.98) * i16::MAX as f32) as i16)
        .collect()
}

fn alarm_burst_pcm(kind: AlarmKind, gain: f32) -> (Vec<i16>, u64) {
    match kind {
        AlarmKind::Complete => {
            let tones = vec![
                ToneSpec { freq: 3000.0, duration_sec: 0.075, gain, delay_sec: 0.00, shape: WaveShape::SquareFiltered },
                ToneSpec { freq: 3000.0, duration_sec: 0.075, gain, delay_sec: 0.11, shape: WaveShape::SquareFiltered },
                ToneSpec { freq: 3000.0, duration_sec: 0.075, gain, delay_sec: 0.22, shape: WaveShape::SquareFiltered },
                ToneSpec { freq: 3000.0, duration_sec: 0.075, gain, delay_sec: 0.33, shape: WaveShape::SquareFiltered },
            ];
            (synthesize_tones_pcm(&tones, 0.45), 1000)
        }
        AlarmKind::PhaseSwitch => {
            let tones = vec![
                ToneSpec { freq: 2700.0, duration_sec: 0.08, gain, delay_sec: 0.00, shape: WaveShape::SquareFiltered },
                ToneSpec { freq: 3300.0, duration_sec: 0.09, gain, delay_sec: 0.13, shape: WaveShape::SquareFiltered },
            ];
            (synthesize_tones_pcm(&tones, 0.28), 750)
        }
    }
}

fn audio_worker_loop(rx: mpsc::Receiver<AudioCmd>, alarm_gen: Arc<AtomicU64>) {
    while let Ok(cmd) = rx.recv() {
        match cmd {
            AudioCmd::PlayTones { tones } => {
                // Coalesce burst button clicks by playing the latest queued short beep if multiple piled up
                let pcm = synthesize_tones_pcm(&tones, 0.04);
                play_pcm_blocking(&pcm, None, 0);
            }
            AudioCmd::StartAlarm {
                kind,
                duration_ms,
                gain,
                gen,
            } => {
                if alarm_gen.load(Ordering::SeqCst) != gen {
                    continue;
                }
                let (burst_pcm, interval_ms) = alarm_burst_pcm(kind, gain);
                let started = std::time::Instant::now();
                let mut burst_idx: u64 = 0;

                while alarm_gen.load(Ordering::SeqCst) == gen {
                    let elapsed_ms = started.elapsed().as_millis() as u64;
                    if elapsed_ms + 150 >= duration_ms {
                        break;
                    }
                    play_pcm_blocking(&burst_pcm, Some(&alarm_gen), gen);
                    burst_idx += 1;

                    let next_burst_at_ms = burst_idx * interval_ms;
                    while alarm_gen.load(Ordering::SeqCst) == gen {
                        let now_ms = started.elapsed().as_millis() as u64;
                        if now_ms >= next_burst_at_ms || now_ms + 150 >= duration_ms {
                            break;
                        }
                        let sleep_ms = (next_burst_at_ms - now_ms).min(25);
                        thread::sleep(std::time::Duration::from_millis(sleep_ms));
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn play_pcm_blocking(samples: &[i16], cancel_gen: Option<&AtomicU64>, expected_gen: u64) {
    use std::mem::size_of;
    use std::ptr::{null_mut, addr_of_mut};
    use windows_sys::Win32::Media::Audio::{
        waveOutClose, waveOutOpen, waveOutPrepareHeader, waveOutReset, waveOutUnprepareHeader,
        waveOutWrite, HWAVEOUT, WAVEFORMATEX, WAVEHDR, WAVE_FORMAT_PCM, WAVE_MAPPER, WHDR_DONE,
    };

    if samples.is_empty() {
        return;
    }

    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: 1,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * 2,
        nBlockAlign: 2,
        wBitsPerSample: 16,
        cbSize: 0,
    };

    unsafe {
        let mut hwo: HWAVEOUT = null_mut();
        let res = waveOutOpen(
            addr_of_mut!(hwo),
            WAVE_MAPPER,
            &format,
            0,
            0,
            0,
        );
        if res != 0 || hwo.is_null() {
            return;
        }

        let mut hdr = WAVEHDR {
            lpData: samples.as_ptr() as *mut u8,
            dwBufferLength: (samples.len() * size_of::<i16>()) as u32,
            dwBytesRecorded: 0,
            dwUser: 0,
            dwFlags: 0,
            dwLoops: 0,
            lpNext: null_mut(),
            reserved: 0,
        };

        if waveOutPrepareHeader(hwo, addr_of_mut!(hdr), size_of::<WAVEHDR>() as u32) == 0 {
            if waveOutWrite(hwo, addr_of_mut!(hdr), size_of::<WAVEHDR>() as u32) == 0 {
                loop {
                    std::sync::atomic::compiler_fence(Ordering::SeqCst);
                    let flags = std::ptr::addr_of!(hdr.dwFlags).read_unaligned();
                    if (flags & WHDR_DONE) != 0 {
                        break;
                    }
                    if let Some(gen_atom) = cancel_gen {
                        if gen_atom.load(Ordering::SeqCst) != expected_gen {
                            waveOutReset(hwo);
                            break;
                        }
                    }
                    thread::sleep(std::time::Duration::from_millis(10));
                }
            }
            waveOutUnprepareHeader(hwo, addr_of_mut!(hdr), size_of::<WAVEHDR>() as u32);
        }

        waveOutClose(hwo);
    }
}

#[cfg(not(windows))]
fn play_pcm_blocking(_samples: &[i16], _cancel_gen: Option<&AtomicU64>, _expected_gen: u64) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthesizes_non_empty_pcm_buffers() {
        let pcm = synthesize_tones_pcm(
            &[ToneSpec {
                freq: 3200.0,
                duration_sec: 0.032,
                gain: 0.2,
                delay_sec: 0.0,
                shape: WaveShape::Sine,
            }],
            0.04,
        );
        assert!(pcm.len() > 1000);
        assert!(pcm.iter().any(|&s| s != 0));
    }
}
