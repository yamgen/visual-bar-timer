use std::time::Instant;

use crate::bar_math::{
    compute_countdown_bars, compute_countdown_progress, compute_countup_bars,
    compute_countup_progress, split_minutes_seconds,
};
use crate::types::{
    AlarmKind, BarDirection, DialUnit, EngineEvent, PersistedTimerState, RepeatPhase, TimerMode,
    TimerSnapshot, TimerStateKind, VolumeLevel, ALARM_COMPLETE_MS, ALARM_PHASE_SWITCH_MS,
    MAX_COUNTDOWN_SECONDS, MAX_COUNTUP_SECONDS, MAX_REPEAT_COUNT, MIN_REPEAT_COUNT, TOTAL_BARS,
};

pub trait Clock: Send + Sync {
    fn now_ms(&self) -> f64;
}

pub struct MonotonicClock {
    origin: Instant,
}

impl MonotonicClock {
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl Default for MonotonicClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for MonotonicClock {
    fn now_ms(&self) -> f64 {
        self.origin.elapsed().as_secs_f64() * 1000.0
    }
}

pub struct TimerEngine {
    clock: Box<dyn Clock>,

    // Persisted state
    mode: TimerMode,
    normal_set_seconds: u32,
    repeat_work_seconds: u32,
    repeat_break_seconds: u32,
    repeat_count: u32,
    repeat_configured: bool,
    half_notify_enabled: bool,
    volume: VolumeLevel,

    // Runtime state
    state: TimerStateKind,
    dial_unit: DialUnit,

    // Monotonic clock measurement
    run_start_at_ms: f64,
    phase_total_ms: f64,
    accumulated_elapsed_ms: f64,
    half_notified: bool,

    // Repeat runtime context
    remaining_repeat_count: u32,
    active_repeat_phase: RepeatPhase,
    next_repeat_phase_after_alarm: RepeatPhase,

    // Alarm management
    alarm_start_at_ms: f64,
    alarm_duration_ms: f64,
}

impl TimerEngine {
    pub fn new(initial: Option<PersistedTimerState>) -> Self {
        Self::with_clock(initial, Box::new(MonotonicClock::new()))
    }

    pub fn with_clock(initial: Option<PersistedTimerState>, clock: Box<dyn Clock>) -> Self {
        let mut engine = Self {
            clock,
            mode: TimerMode::Normal,
            normal_set_seconds: 0,
            repeat_work_seconds: 0,
            repeat_break_seconds: 0,
            repeat_count: 1,
            repeat_configured: false,
            half_notify_enabled: false,
            volume: VolumeLevel::Low,
            state: TimerStateKind::NormalIdle,
            dial_unit: DialUnit::Minutes,
            run_start_at_ms: 0.0,
            phase_total_ms: 0.0,
            accumulated_elapsed_ms: 0.0,
            half_notified: false,
            remaining_repeat_count: 1,
            active_repeat_phase: RepeatPhase::Work,
            next_repeat_phase_after_alarm: RepeatPhase::Break,
            alarm_start_at_ms: 0.0,
            alarm_duration_ms: 0.0,
        };

        if let Some(init) = initial {
            engine.mode = init.mode;
            engine.normal_set_seconds = init.normal_set_seconds.min(MAX_COUNTDOWN_SECONDS);
            engine.repeat_work_seconds = init.repeat_work_seconds.min(MAX_COUNTDOWN_SECONDS);
            engine.repeat_break_seconds = init.repeat_break_seconds.min(MAX_COUNTDOWN_SECONDS);
            engine.repeat_count = init.repeat_count.clamp(MIN_REPEAT_COUNT, MAX_REPEAT_COUNT);
            engine.repeat_configured = init.repeat_configured
                && engine.repeat_work_seconds >= 1
                && engine.repeat_break_seconds >= 1;
            engine.half_notify_enabled = init.half_notify_enabled;
            engine.volume = init.volume;
        }

        engine.sync_idle_state_for_mode();
        engine
    }

    pub fn get_persisted_state(&self) -> PersistedTimerState {
        PersistedTimerState {
            mode: self.mode,
            normal_set_seconds: self.normal_set_seconds,
            repeat_work_seconds: self.repeat_work_seconds,
            repeat_break_seconds: self.repeat_break_seconds,
            repeat_count: self.repeat_count,
            repeat_configured: self.repeat_configured,
            half_notify_enabled: self.half_notify_enabled,
            volume: self.volume,
        }
    }

    pub fn volume(&self) -> VolumeLevel {
        self.volume
    }

    fn sync_idle_state_for_mode(&mut self) {
        self.dial_unit = DialUnit::Minutes;
        self.accumulated_elapsed_ms = 0.0;
        self.half_notified = false;
        match self.mode {
            TimerMode::Normal => {
                self.state = if self.normal_set_seconds > 0 {
                    TimerStateKind::NormalSet
                } else {
                    TimerStateKind::NormalIdle
                };
            }
            TimerMode::Repeat => {
                if self.repeat_configured
                    && self.repeat_work_seconds >= 1
                    && self.repeat_break_seconds >= 1
                {
                    self.state = TimerStateKind::RepeatReady;
                    self.remaining_repeat_count = self.repeat_count;
                    self.active_repeat_phase = RepeatPhase::Work;
                } else {
                    self.state = TimerStateKind::RepeatInit;
                    self.repeat_work_seconds = 0;
                    self.repeat_break_seconds = 0;
                    self.repeat_count = 1;
                    self.repeat_configured = false;
                }
            }
        }
    }

    pub fn can_switch_mode(&self) -> bool {
        matches!(
            self.state,
            TimerStateKind::NormalIdle
                | TimerStateKind::NormalSet
                | TimerStateKind::RepeatInit
                | TimerStateKind::RepeatReady
        )
    }

    pub fn press_mode(&mut self) -> (bool, Vec<EngineEvent>) {
        if !self.can_switch_mode() {
            return (false, Vec::new());
        }
        self.mode = match self.mode {
            TimerMode::Normal => TimerMode::Repeat,
            TimerMode::Repeat => TimerMode::Normal,
        };
        self.sync_idle_state_for_mode();
        (true, vec![EngineEvent::ButtonBeep])
    }

    pub fn press_half_notify(&mut self) -> Vec<EngineEvent> {
        self.half_notify_enabled = !self.half_notify_enabled;
        vec![EngineEvent::ButtonBeep]
    }

    pub fn set_volume(&mut self, next: VolumeLevel) -> Vec<EngineEvent> {
        if self.volume == next {
            return Vec::new();
        }
        self.volume = next;
        if next != VolumeLevel::Mute {
            vec![EngineEvent::VolumeSample { volume: next }]
        } else {
            Vec::new()
        }
    }

    pub fn cycle_volume(&mut self) -> Vec<EngineEvent> {
        let next = match self.volume {
            VolumeLevel::High => VolumeLevel::Low,
            VolumeLevel::Low => VolumeLevel::Mute,
            VolumeLevel::Mute => VolumeLevel::High,
        };
        self.set_volume(next)
    }

    pub fn can_adjust(&self) -> bool {
        matches!(
            self.state,
            TimerStateKind::NormalIdle
                | TimerStateKind::NormalSet
                | TimerStateKind::RepeatInit
                | TimerStateKind::RepeatSetWork
                | TimerStateKind::RepeatSetBreak
                | TimerStateKind::RepeatSetCount
        )
    }

    fn can_select_time_unit(&self) -> bool {
        matches!(
            self.state,
            TimerStateKind::NormalIdle
                | TimerStateKind::NormalSet
                | TimerStateKind::RepeatInit
                | TimerStateKind::RepeatSetWork
                | TimerStateKind::RepeatSetBreak
        )
    }

    pub fn set_dial_unit(&mut self, unit: DialUnit) -> (bool, Vec<EngineEvent>) {
        if !self.can_select_time_unit() || self.dial_unit == unit {
            return (false, Vec::new());
        }
        self.dial_unit = unit;
        (true, vec![EngineEvent::ButtonBeep])
    }

    pub fn press_dial_push(&mut self) -> (bool, Vec<EngineEvent>) {
        if !self.can_select_time_unit() {
            return (false, Vec::new());
        }
        self.dial_unit = match self.dial_unit {
            DialUnit::Seconds => DialUnit::Minutes,
            DialUnit::Minutes => DialUnit::Seconds,
        };
        (true, vec![EngineEvent::ButtonBeep])
    }

    fn apply_time_delta(&self, current: u32, delta: i32) -> u32 {
        match self.dial_unit {
            DialUnit::Minutes => {
                let mins = (current / 60) as i32;
                let secs = current % 60;
                let next_mins = (mins + delta).clamp(0, 199) as u32;
                next_mins * 60 + secs
            }
            DialUnit::Seconds => (current as i32 + delta).clamp(0, MAX_COUNTDOWN_SECONDS as i32) as u32,
        }
    }

    pub fn adjust_by_delta(&mut self, delta: i32) -> (bool, Vec<EngineEvent>) {
        if delta == 0 || !self.can_adjust() {
            return (false, Vec::new());
        }

        match self.state {
            TimerStateKind::NormalIdle | TimerStateKind::NormalSet => {
                let next = self.apply_time_delta(self.normal_set_seconds, delta);
                if next == self.normal_set_seconds {
                    return (false, Vec::new());
                }
                self.normal_set_seconds = next;
                self.state = if self.normal_set_seconds > 0 {
                    TimerStateKind::NormalSet
                } else {
                    TimerStateKind::NormalIdle
                };
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatInit | TimerStateKind::RepeatSetWork => {
                let next = self.apply_time_delta(self.repeat_work_seconds, delta);
                if next == self.repeat_work_seconds && self.state == TimerStateKind::RepeatSetWork {
                    return (false, Vec::new());
                }
                if next == 0 && self.state == TimerStateKind::RepeatInit {
                    return (false, Vec::new());
                }
                self.repeat_work_seconds = next;
                self.repeat_configured = false;
                self.state = TimerStateKind::RepeatSetWork;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetBreak => {
                let next = self.apply_time_delta(self.repeat_break_seconds, delta);
                if next == self.repeat_break_seconds {
                    return (false, Vec::new());
                }
                self.repeat_break_seconds = next;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetCount => {
                let next = (self.repeat_count as i32 + delta)
                    .clamp(MIN_REPEAT_COUNT as i32, MAX_REPEAT_COUNT as i32)
                    as u32;
                if next == self.repeat_count {
                    return (false, Vec::new());
                }
                self.repeat_count = next;
                (true, vec![EngineEvent::ButtonBeep])
            }
            _ => (false, Vec::new()),
        }
    }

    pub fn set_normal_time_directly(&mut self, seconds: u32) -> (bool, Vec<EngineEvent>) {
        if !matches!(self.state, TimerStateKind::NormalIdle | TimerStateKind::NormalSet) {
            return (false, Vec::new());
        }
        self.normal_set_seconds = seconds.min(MAX_COUNTDOWN_SECONDS);
        self.state = if self.normal_set_seconds > 0 {
            TimerStateKind::NormalSet
        } else {
            TimerStateKind::NormalIdle
        };
        (true, vec![EngineEvent::ButtonBeep])
    }

    pub fn apply_repeat_preset(
        &mut self,
        work_seconds: u32,
        break_seconds: u32,
        count: u32,
    ) -> (bool, Vec<EngineEvent>) {
        if !self.can_switch_mode() {
            return (false, Vec::new());
        }
        let w = work_seconds.min(MAX_COUNTDOWN_SECONDS);
        let b = break_seconds.min(MAX_COUNTDOWN_SECONDS);
        let c = count.clamp(MIN_REPEAT_COUNT, MAX_REPEAT_COUNT);
        if w < 1 || b < 1 {
            return (false, Vec::new());
        }
        self.mode = TimerMode::Repeat;
        self.repeat_work_seconds = w;
        self.repeat_break_seconds = b;
        self.repeat_count = c;
        self.repeat_configured = true;
        self.sync_idle_state_for_mode();
        (true, vec![EngineEvent::ButtonBeep])
    }

    pub fn press_start_stop(&mut self) -> (bool, Vec<EngineEvent>) {
        let now = self.clock.now_ms();

        match self.state {
            TimerStateKind::NormalIdle => {
                self.state = TimerStateKind::NormalCountupRun;
                self.run_start_at_ms = now;
                self.accumulated_elapsed_ms = 0.0;
                self.phase_total_ms = (MAX_COUNTUP_SECONDS as f64) * 1000.0;
                self.half_notified = false;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalSet => {
                self.state = TimerStateKind::NormalCountdownRun;
                self.run_start_at_ms = now;
                self.accumulated_elapsed_ms = 0.0;
                self.phase_total_ms = (self.normal_set_seconds as f64) * 1000.0;
                self.half_notified = false;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalCountdownRun => {
                self.accumulated_elapsed_ms += (now - self.run_start_at_ms).max(0.0);
                self.state = TimerStateKind::NormalCountdownPause;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalCountdownPause => {
                self.run_start_at_ms = now;
                self.state = TimerStateKind::NormalCountdownRun;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalCountupRun => {
                self.accumulated_elapsed_ms += (now - self.run_start_at_ms).max(0.0);
                self.state = TimerStateKind::NormalCountupPause;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalCountupPause => {
                self.run_start_at_ms = now;
                self.state = TimerStateKind::NormalCountupRun;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalAlarmCd => {
                self.state = TimerStateKind::NormalSet;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                (true, vec![EngineEvent::AlarmStop])
            }
            TimerStateKind::NormalAlarmCu => {
                self.state = TimerStateKind::NormalIdle;
                self.normal_set_seconds = 0;
                self.accumulated_elapsed_ms = 0.0;
                (true, vec![EngineEvent::AlarmStop])
            }
            TimerStateKind::RepeatInit => (false, Vec::new()),
            TimerStateKind::RepeatSetWork => {
                if self.repeat_work_seconds < 1 {
                    return (false, Vec::new());
                }
                self.state = TimerStateKind::RepeatSetBreak;
                self.dial_unit = DialUnit::Minutes;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetBreak => {
                if self.repeat_break_seconds < 1 {
                    return (false, Vec::new());
                }
                self.state = TimerStateKind::RepeatSetCount;
                if self.repeat_count < MIN_REPEAT_COUNT {
                    self.repeat_count = MIN_REPEAT_COUNT;
                }
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetCount => {
                self.repeat_configured = true;
                self.remaining_repeat_count = self.repeat_count;
                self.active_repeat_phase = RepeatPhase::Work;
                self.state = TimerStateKind::RepeatReady;
                self.dial_unit = DialUnit::Minutes;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatReady => {
                self.remaining_repeat_count = self.repeat_count;
                self.start_repeat_phase(RepeatPhase::Work, now);
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatWorkRun | TimerStateKind::RepeatBreakRun => {
                self.accumulated_elapsed_ms += (now - self.run_start_at_ms).max(0.0);
                self.state = TimerStateKind::RepeatPause;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatPause => {
                self.run_start_at_ms = now;
                self.state = match self.active_repeat_phase {
                    RepeatPhase::Work => TimerStateKind::RepeatWorkRun,
                    RepeatPhase::Break => TimerStateKind::RepeatBreakRun,
                };
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatPhaseAlarm => {
                self.advance_after_phase_alarm(now);
                (true, vec![EngineEvent::AlarmStop])
            }
            TimerStateKind::RepeatDoneAlarm => {
                self.state = TimerStateKind::RepeatReady;
                self.remaining_repeat_count = self.repeat_count;
                self.active_repeat_phase = RepeatPhase::Work;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                (true, vec![EngineEvent::AlarmStop])
            }
        }
    }

    pub fn press_reset(&mut self) -> (bool, Vec<EngineEvent>) {
        match self.state {
            TimerStateKind::NormalCountupRun | TimerStateKind::NormalCountupPause => {
                self.normal_set_seconds = 0;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                self.dial_unit = DialUnit::Minutes;
                self.state = TimerStateKind::NormalIdle;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalSet => (false, Vec::new()),
            TimerStateKind::NormalCountdownRun | TimerStateKind::NormalCountdownPause => {
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                self.dial_unit = DialUnit::Minutes;
                self.state = if self.normal_set_seconds > 0 {
                    TimerStateKind::NormalSet
                } else {
                    TimerStateKind::NormalIdle
                };
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalAlarmCd => {
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                self.dial_unit = DialUnit::Minutes;
                self.state = if self.normal_set_seconds > 0 {
                    TimerStateKind::NormalSet
                } else {
                    TimerStateKind::NormalIdle
                };
                (true, vec![EngineEvent::AlarmStop, EngineEvent::ButtonBeep])
            }
            TimerStateKind::NormalAlarmCu => {
                self.normal_set_seconds = 0;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                self.dial_unit = DialUnit::Minutes;
                self.state = TimerStateKind::NormalIdle;
                (true, vec![EngineEvent::AlarmStop, EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetWork => {
                self.repeat_work_seconds = 0;
                self.dial_unit = DialUnit::Minutes;
                self.state = TimerStateKind::RepeatInit;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetBreak => {
                self.repeat_break_seconds = 0;
                self.dial_unit = DialUnit::Minutes;
                self.state = TimerStateKind::RepeatSetWork;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatSetCount => {
                self.repeat_count = 1;
                self.dial_unit = DialUnit::Minutes;
                self.state = TimerStateKind::RepeatSetBreak;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatReady => {
                self.repeat_configured = false;
                self.state = TimerStateKind::RepeatSetCount;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatWorkRun
            | TimerStateKind::RepeatBreakRun
            | TimerStateKind::RepeatPause => {
                self.state = TimerStateKind::RepeatReady;
                self.remaining_repeat_count = self.repeat_count;
                self.active_repeat_phase = RepeatPhase::Work;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                (true, vec![EngineEvent::ButtonBeep])
            }
            TimerStateKind::RepeatPhaseAlarm | TimerStateKind::RepeatDoneAlarm => {
                self.state = TimerStateKind::RepeatReady;
                self.remaining_repeat_count = self.repeat_count;
                self.active_repeat_phase = RepeatPhase::Work;
                self.accumulated_elapsed_ms = 0.0;
                self.half_notified = false;
                (true, vec![EngineEvent::AlarmStop, EngineEvent::ButtonBeep])
            }
            _ => (false, Vec::new()),
        }
    }

    pub fn press_all_reset(&mut self) -> (bool, Vec<EngineEvent>) {
        let mut events = Vec::new();
        if self.mode == TimerMode::Normal {
            if matches!(
                self.state,
                TimerStateKind::NormalAlarmCd | TimerStateKind::NormalAlarmCu
            ) {
                events.push(EngineEvent::AlarmStop);
            }
            self.normal_set_seconds = 0;
            self.accumulated_elapsed_ms = 0.0;
            self.half_notified = false;
            self.dial_unit = DialUnit::Minutes;
            self.state = TimerStateKind::NormalIdle;
            events.push(EngineEvent::ButtonBeep);
            return (true, events);
        }

        if matches!(
            self.state,
            TimerStateKind::RepeatPhaseAlarm | TimerStateKind::RepeatDoneAlarm
        ) {
            events.push(EngineEvent::AlarmStop);
        }
        self.repeat_work_seconds = 0;
        self.repeat_break_seconds = 0;
        self.repeat_count = 1;
        self.repeat_configured = false;
        self.remaining_repeat_count = 1;
        self.active_repeat_phase = RepeatPhase::Work;
        self.accumulated_elapsed_ms = 0.0;
        self.half_notified = false;
        self.dial_unit = DialUnit::Minutes;
        self.state = TimerStateKind::RepeatInit;
        events.push(EngineEvent::ButtonBeep);
        (true, events)
    }

    fn start_repeat_phase(&mut self, phase: RepeatPhase, now: f64) {
        self.active_repeat_phase = phase;
        self.run_start_at_ms = now;
        self.accumulated_elapsed_ms = 0.0;
        self.half_notified = false;
        self.phase_total_ms = match phase {
            RepeatPhase::Work => (self.repeat_work_seconds as f64) * 1000.0,
            RepeatPhase::Break => (self.repeat_break_seconds as f64) * 1000.0,
        };
        self.state = match phase {
            RepeatPhase::Work => TimerStateKind::RepeatWorkRun,
            RepeatPhase::Break => TimerStateKind::RepeatBreakRun,
        };
    }

    fn advance_after_phase_alarm(&mut self, now: f64) {
        if self.next_repeat_phase_after_alarm == RepeatPhase::Work {
            self.remaining_repeat_count = self.remaining_repeat_count.saturating_sub(1).max(1);
        }
        let next_phase = self.next_repeat_phase_after_alarm;
        self.start_repeat_phase(next_phase, now);
    }

    pub fn tick(&mut self) -> Vec<EngineEvent> {
        let now = self.clock.now_ms();
        let mut events = Vec::new();

        match self.state {
            TimerStateKind::NormalCountdownRun => {
                let elapsed = self.get_current_elapsed_ms(now);
                let remaining = (self.phase_total_ms - elapsed).max(0.0);
                self.check_half_notify(remaining, "normal", &mut events);

                if remaining <= 0.0 {
                    self.state = TimerStateKind::NormalAlarmCd;
                    self.alarm_start_at_ms = now;
                    self.alarm_duration_ms = ALARM_COMPLETE_MS as f64;
                    events.push(EngineEvent::AlarmStart {
                        kind: AlarmKind::Complete,
                        duration_ms: ALARM_COMPLETE_MS,
                        title: "タイマー完了".to_string(),
                        body: "設定したカウントダウンが終了しました。".to_string(),
                    });
                }
            }
            TimerStateKind::NormalCountupRun => {
                let elapsed = self.get_current_elapsed_ms(now);
                let max_ms = (MAX_COUNTUP_SECONDS as f64) * 1000.0;
                if elapsed >= max_ms {
                    self.accumulated_elapsed_ms = max_ms;
                    self.state = TimerStateKind::NormalAlarmCu;
                    self.alarm_start_at_ms = now;
                    self.alarm_duration_ms = ALARM_COMPLETE_MS as f64;
                    events.push(EngineEvent::AlarmStart {
                        kind: AlarmKind::Complete,
                        duration_ms: ALARM_COMPLETE_MS,
                        title: "カウントアップ上限到達".to_string(),
                        body: "最大計測時間（199分59秒）に達しました。".to_string(),
                    });
                }
            }
            TimerStateKind::NormalAlarmCd => {
                if now - self.alarm_start_at_ms >= self.alarm_duration_ms {
                    events.push(EngineEvent::AlarmStop);
                    self.state = TimerStateKind::NormalSet;
                    self.accumulated_elapsed_ms = 0.0;
                    self.half_notified = false;
                }
            }
            TimerStateKind::NormalAlarmCu => {
                if now - self.alarm_start_at_ms >= self.alarm_duration_ms {
                    events.push(EngineEvent::AlarmStop);
                    self.state = TimerStateKind::NormalIdle;
                    self.normal_set_seconds = 0;
                    self.accumulated_elapsed_ms = 0.0;
                }
            }
            TimerStateKind::RepeatWorkRun => {
                let elapsed = self.get_current_elapsed_ms(now);
                let remaining = (self.phase_total_ms - elapsed).max(0.0);
                self.check_half_notify(remaining, "work", &mut events);

                if remaining <= 0.0 {
                    if self.remaining_repeat_count <= 1 {
                        self.state = TimerStateKind::RepeatDoneAlarm;
                        self.alarm_start_at_ms = now;
                        self.alarm_duration_ms = ALARM_COMPLETE_MS as f64;
                        events.push(EngineEvent::AlarmStart {
                            kind: AlarmKind::Complete,
                            duration_ms: ALARM_COMPLETE_MS,
                            title: "リピート計測完了".to_string(),
                            body: format!("すべての作業（{}回）が完了しました。", self.repeat_count),
                        });
                    } else {
                        self.state = TimerStateKind::RepeatPhaseAlarm;
                        self.next_repeat_phase_after_alarm = RepeatPhase::Break;
                        self.alarm_start_at_ms = now;
                        self.alarm_duration_ms = ALARM_PHASE_SWITCH_MS as f64;
                        events.push(EngineEvent::AlarmStart {
                            kind: AlarmKind::PhaseSwitch,
                            duration_ms: ALARM_PHASE_SWITCH_MS,
                            title: "作業時間終了 → 休憩時間へ".to_string(),
                            body: format!(
                                "休憩時間に切り替わります（残り作業 {} 回）。",
                                self.remaining_repeat_count - 1
                            ),
                        });
                    }
                }
            }
            TimerStateKind::RepeatBreakRun => {
                let elapsed = self.get_current_elapsed_ms(now);
                let remaining = (self.phase_total_ms - elapsed).max(0.0);
                self.check_half_notify(remaining, "break", &mut events);

                if remaining <= 0.0 {
                    self.state = TimerStateKind::RepeatPhaseAlarm;
                    self.next_repeat_phase_after_alarm = RepeatPhase::Work;
                    self.alarm_start_at_ms = now;
                    self.alarm_duration_ms = ALARM_PHASE_SWITCH_MS as f64;
                    events.push(EngineEvent::AlarmStart {
                        kind: AlarmKind::PhaseSwitch,
                        duration_ms: ALARM_PHASE_SWITCH_MS,
                        title: "休憩時間終了 → 作業時間へ".to_string(),
                        body: format!(
                            "次の作業時間が始まります（残り作業 {} 回）。",
                            self.remaining_repeat_count.saturating_sub(1)
                        ),
                    });
                }
            }
            TimerStateKind::RepeatPhaseAlarm => {
                if now - self.alarm_start_at_ms >= self.alarm_duration_ms {
                    events.push(EngineEvent::AlarmStop);
                    self.advance_after_phase_alarm(now);
                }
            }
            TimerStateKind::RepeatDoneAlarm => {
                if now - self.alarm_start_at_ms >= self.alarm_duration_ms {
                    events.push(EngineEvent::AlarmStop);
                    self.state = TimerStateKind::RepeatReady;
                    self.remaining_repeat_count = self.repeat_count;
                    self.active_repeat_phase = RepeatPhase::Work;
                    self.accumulated_elapsed_ms = 0.0;
                    self.half_notified = false;
                }
            }
            _ => {}
        }

        events
    }

    fn get_current_elapsed_ms(&self, now: f64) -> f64 {
        self.accumulated_elapsed_ms + (now - self.run_start_at_ms).max(0.0)
    }

    fn check_half_notify(
        &mut self,
        remaining_ms: f64,
        phase_label: &'static str,
        events: &mut Vec<EngineEvent>,
    ) {
        if self.half_notified || self.phase_total_ms <= 0.0 {
            return;
        }
        if remaining_ms <= self.phase_total_ms / 2.0 {
            self.half_notified = true;
            if self.half_notify_enabled && self.volume != VolumeLevel::Mute {
                events.push(EngineEvent::HalfNotify { phase_label });
            }
        }
    }

    pub fn is_running(&self) -> bool {
        matches!(
            self.state,
            TimerStateKind::NormalCountdownRun
                | TimerStateKind::NormalCountupRun
                | TimerStateKind::NormalAlarmCd
                | TimerStateKind::NormalAlarmCu
                | TimerStateKind::RepeatWorkRun
                | TimerStateKind::RepeatBreakRun
                | TimerStateKind::RepeatPhaseAlarm
                | TimerStateKind::RepeatDoneAlarm
        )
    }

    pub fn get_snapshot(&self) -> TimerSnapshot {
        let now = self.clock.now_ms();
        let mut display_total_seconds: u32 = 0;
        let mut lit_bars: u32 = 0;
        let mut bar_progress: f64 = 0.0;
        let mut remaining_ms_out: u64 = 0;
        let mut elapsed_ms_out: u64 = 0;
        let mut total_ms_out: u64 = 0;
        let mut bar_direction = BarDirection::Countdown;
        let mut active_dial_unit: Option<DialUnit> = None;
        let mut blink_time = false;
        let mut blink_repeat_count = false;
        let mut repeat_icon: Option<RepeatPhase> = None;
        let mut display_repeat_count: Option<u32> = None;
        let mut is_running = false;
        let mut is_alarming = false;
        let status_label: String;

        match self.state {
            TimerStateKind::NormalIdle => {
                active_dial_unit = Some(self.dial_unit);
                status_label =
                    "通常計測：待機（スタートでカウントアップ / 右ボタンで時間設定）".to_string();
            }
            TimerStateKind::NormalSet => {
                display_total_seconds = self.normal_set_seconds;
                lit_bars = TOTAL_BARS;
                bar_progress = 1.0;
                total_ms_out = (self.normal_set_seconds as u64) * 1000;
                remaining_ms_out = total_ms_out;
                active_dial_unit = Some(self.dial_unit);
                status_label = "通常計測：カウントダウン待機".to_string();
            }
            TimerStateKind::NormalCountdownRun => {
                let remaining_ms = (self.phase_total_ms - self.get_current_elapsed_ms(now)).max(0.0);
                let rem_u64 = remaining_ms.round() as u64;
                let tot_u64 = self.phase_total_ms.round() as u64;
                display_total_seconds = (remaining_ms / 1000.0).ceil() as u32;
                lit_bars = compute_countdown_bars(rem_u64, tot_u64);
                bar_progress = compute_countdown_progress(rem_u64, tot_u64);
                remaining_ms_out = rem_u64;
                total_ms_out = tot_u64;
                is_running = true;
                status_label = "通常計測：カウントダウン中".to_string();
            }
            TimerStateKind::NormalCountdownPause => {
                let remaining_ms = (self.phase_total_ms - self.accumulated_elapsed_ms).max(0.0);
                let rem_u64 = remaining_ms.round() as u64;
                let tot_u64 = self.phase_total_ms.round() as u64;
                display_total_seconds = (remaining_ms / 1000.0).ceil() as u32;
                lit_bars = compute_countdown_bars(rem_u64, tot_u64);
                bar_progress = compute_countdown_progress(rem_u64, tot_u64);
                remaining_ms_out = rem_u64;
                total_ms_out = tot_u64;
                status_label = "通常計測：一時停止中".to_string();
            }
            TimerStateKind::NormalCountupRun => {
                let max_ms = (MAX_COUNTUP_SECONDS as f64) * 1000.0;
                let elapsed_ms = self.get_current_elapsed_ms(now).min(max_ms);
                let el_u64 = elapsed_ms.round() as u64;
                display_total_seconds = (elapsed_ms / 1000.0).floor() as u32;
                lit_bars = compute_countup_bars(el_u64);
                bar_progress = compute_countup_progress(el_u64);
                elapsed_ms_out = el_u64;
                total_ms_out = (MAX_COUNTUP_SECONDS as u64) * 1000;
                bar_direction = BarDirection::Countup;
                is_running = true;
                status_label = "通常計測：カウントアップ中".to_string();
            }
            TimerStateKind::NormalCountupPause => {
                let max_ms = (MAX_COUNTUP_SECONDS as f64) * 1000.0;
                let elapsed_ms = self.accumulated_elapsed_ms.min(max_ms);
                let el_u64 = elapsed_ms.round() as u64;
                display_total_seconds = (elapsed_ms / 1000.0).floor() as u32;
                lit_bars = compute_countup_bars(el_u64);
                bar_progress = compute_countup_progress(el_u64);
                elapsed_ms_out = el_u64;
                total_ms_out = (MAX_COUNTUP_SECONDS as u64) * 1000;
                bar_direction = BarDirection::Countup;
                status_label = "通常計測：カウントアップ一時停止中".to_string();
            }
            TimerStateKind::NormalAlarmCd => {
                total_ms_out = self.phase_total_ms.round() as u64;
                blink_time = true;
                is_running = true;
                is_alarming = true;
                status_label = "通常計測：完了アラーム中".to_string();
            }
            TimerStateKind::NormalAlarmCu => {
                let max_ms_u64 = (MAX_COUNTUP_SECONDS as u64) * 1000;
                display_total_seconds = MAX_COUNTUP_SECONDS;
                lit_bars = TOTAL_BARS;
                bar_progress = 1.0;
                elapsed_ms_out = max_ms_u64;
                total_ms_out = max_ms_u64;
                bar_direction = BarDirection::Countup;
                blink_time = true;
                is_running = true;
                is_alarming = true;
                status_label = "通常計測：カウントアップ上限アラーム中".to_string();
            }
            TimerStateKind::RepeatInit => {
                repeat_icon = Some(RepeatPhase::Work);
                active_dial_unit = Some(self.dial_unit);
                status_label = "リピート計測：作業時間を設定してください".to_string();
            }
            TimerStateKind::RepeatSetWork => {
                display_total_seconds = self.repeat_work_seconds;
                lit_bars = if self.repeat_work_seconds > 0 { TOTAL_BARS } else { 0 };
                bar_progress = if self.repeat_work_seconds > 0 { 1.0 } else { 0.0 };
                total_ms_out = (self.repeat_work_seconds as u64) * 1000;
                remaining_ms_out = total_ms_out;
                repeat_icon = Some(RepeatPhase::Work);
                active_dial_unit = Some(self.dial_unit);
                blink_time = true;
                status_label = "リピート計測：作業時間設定中（決定で休憩時間へ）".to_string();
            }
            TimerStateKind::RepeatSetBreak => {
                display_total_seconds = self.repeat_break_seconds;
                lit_bars = if self.repeat_break_seconds > 0 { TOTAL_BARS } else { 0 };
                bar_progress = if self.repeat_break_seconds > 0 { 1.0 } else { 0.0 };
                total_ms_out = (self.repeat_break_seconds as u64) * 1000;
                remaining_ms_out = total_ms_out;
                repeat_icon = Some(RepeatPhase::Break);
                active_dial_unit = Some(self.dial_unit);
                blink_time = true;
                status_label = "リピート計測：休憩時間設定中（決定でリピート数へ）".to_string();
            }
            TimerStateKind::RepeatSetCount => {
                display_total_seconds = self.repeat_work_seconds;
                lit_bars = TOTAL_BARS;
                bar_progress = 1.0;
                total_ms_out = (self.repeat_work_seconds as u64) * 1000;
                remaining_ms_out = total_ms_out;
                repeat_icon = Some(RepeatPhase::Work);
                display_repeat_count = Some(self.repeat_count);
                blink_repeat_count = true;
                status_label = "リピート計測：リピート数設定中（決定で確定）".to_string();
            }
            TimerStateKind::RepeatReady => {
                display_total_seconds = self.repeat_work_seconds;
                lit_bars = TOTAL_BARS;
                bar_progress = 1.0;
                total_ms_out = (self.repeat_work_seconds as u64) * 1000;
                remaining_ms_out = total_ms_out;
                repeat_icon = Some(RepeatPhase::Work);
                display_repeat_count = Some(self.repeat_count);
                status_label = "リピート計測：待機（スタートで計測開始）".to_string();
            }
            TimerStateKind::RepeatWorkRun => {
                let remaining_ms = (self.phase_total_ms - self.get_current_elapsed_ms(now)).max(0.0);
                let rem_u64 = remaining_ms.round() as u64;
                let tot_u64 = self.phase_total_ms.round() as u64;
                display_total_seconds = (remaining_ms / 1000.0).ceil() as u32;
                lit_bars = compute_countdown_bars(rem_u64, tot_u64);
                bar_progress = compute_countdown_progress(rem_u64, tot_u64);
                remaining_ms_out = rem_u64;
                total_ms_out = tot_u64;
                repeat_icon = Some(RepeatPhase::Work);
                display_repeat_count = Some(self.remaining_repeat_count);
                is_running = true;
                status_label = format!("リピート計測：作業中（残り {} 回）", self.remaining_repeat_count);
            }
            TimerStateKind::RepeatBreakRun => {
                let remaining_ms = (self.phase_total_ms - self.get_current_elapsed_ms(now)).max(0.0);
                let rem_u64 = remaining_ms.round() as u64;
                let tot_u64 = self.phase_total_ms.round() as u64;
                display_total_seconds = (remaining_ms / 1000.0).ceil() as u32;
                lit_bars = compute_countdown_bars(rem_u64, tot_u64);
                bar_progress = compute_countdown_progress(rem_u64, tot_u64);
                remaining_ms_out = rem_u64;
                total_ms_out = tot_u64;
                repeat_icon = Some(RepeatPhase::Break);
                display_repeat_count = Some(self.remaining_repeat_count);
                is_running = true;
                status_label = format!(
                    "リピート計測：休憩中（残り作業 {} 回）",
                    self.remaining_repeat_count.saturating_sub(1)
                );
            }
            TimerStateKind::RepeatPause => {
                let remaining_ms = (self.phase_total_ms - self.accumulated_elapsed_ms).max(0.0);
                let rem_u64 = remaining_ms.round() as u64;
                let tot_u64 = self.phase_total_ms.round() as u64;
                display_total_seconds = (remaining_ms / 1000.0).ceil() as u32;
                lit_bars = compute_countdown_bars(rem_u64, tot_u64);
                bar_progress = compute_countdown_progress(rem_u64, tot_u64);
                remaining_ms_out = rem_u64;
                total_ms_out = tot_u64;
                repeat_icon = Some(self.active_repeat_phase);
                display_repeat_count = Some(self.remaining_repeat_count);
                status_label = match self.active_repeat_phase {
                    RepeatPhase::Work => "リピート計測：作業一時停止中".to_string(),
                    RepeatPhase::Break => "リピート計測：休憩一時停止中".to_string(),
                };
            }
            TimerStateKind::RepeatPhaseAlarm => {
                total_ms_out = self.phase_total_ms.round() as u64;
                repeat_icon = Some(self.active_repeat_phase);
                display_repeat_count = Some(self.remaining_repeat_count);
                blink_time = true;
                is_running = true;
                is_alarming = true;
                status_label = match self.next_repeat_phase_after_alarm {
                    RepeatPhase::Break => "リピート計測：休憩時間へ切り替わり".to_string(),
                    RepeatPhase::Work => "リピート計測：次の作業時間へ切り替わり".to_string(),
                };
            }
            TimerStateKind::RepeatDoneAlarm => {
                total_ms_out = self.phase_total_ms.round() as u64;
                repeat_icon = Some(RepeatPhase::Work);
                display_repeat_count = Some(1);
                blink_time = true;
                is_running = true;
                is_alarming = true;
                status_label = "リピート計測：全リピート完了アラーム中".to_string();
            }
        }

        let (minutes, seconds) = split_minutes_seconds(display_total_seconds);

        TimerSnapshot {
            mode: self.mode,
            state: self.state,
            display_minutes: minutes,
            display_seconds: seconds,
            lit_bars,
            bar_progress,
            remaining_ms: remaining_ms_out,
            elapsed_ms: elapsed_ms_out,
            total_ms: total_ms_out,
            bar_direction,
            active_dial_unit,
            blink_time,
            blink_repeat_count,
            repeat_icon,
            display_repeat_count,
            show_half_notify_icon: self.half_notify_enabled && self.volume != VolumeLevel::Mute,
            half_notify_enabled: self.half_notify_enabled,
            show_mute_icon: self.volume == VolumeLevel::Mute,
            volume: self.volume,
            can_switch_mode: self.can_switch_mode(),
            can_adjust: self.can_adjust(),
            is_running,
            is_alarming,
            status_label,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone)]
    struct FakeClock(Arc<Mutex<f64>>);

    impl FakeClock {
        fn new() -> Self {
            Self(Arc::new(Mutex::new(0.0)))
        }
        fn advance(&self, ms: f64) {
            *self.0.lock().unwrap() += ms;
        }
    }

    impl Clock for FakeClock {
        fn now_ms(&self) -> f64 {
            *self.0.lock().unwrap()
        }
    }

    #[test]
    fn normal_countdown_half_notify_and_alarm_return_to_set() {
        let clock = FakeClock::new();
        let mut engine = TimerEngine::with_clock(
            Some(PersistedTimerState {
                volume: VolumeLevel::High,
                half_notify_enabled: true,
                ..Default::default()
            }),
            Box::new(clock.clone()),
        );

        engine.adjust_by_delta(1); // 1 min
        assert_eq!(engine.get_snapshot().display_minutes, 1);
        engine.press_start_stop();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalCountdownRun);

        clock.advance(30_000.0);
        let evs = engine.tick();
        assert!(evs.iter().any(|e| matches!(e, EngineEvent::HalfNotify { .. })));
        assert_eq!(engine.get_snapshot().lit_bars, 10);

        clock.advance(30_000.0);
        let evs = engine.tick();
        assert!(evs.iter().any(|e| matches!(
            e,
            EngineEvent::AlarmStart {
                kind: AlarmKind::Complete,
                ..
            }
        )));
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalAlarmCd);

        clock.advance(ALARM_COMPLETE_MS as f64);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalSet);
        assert_eq!(engine.get_snapshot().display_minutes, 1);
    }

    #[test]
    fn repeat_cycle_runs_n_work_and_n_minus_1_break() {
        let clock = FakeClock::new();
        let mut engine = TimerEngine::with_clock(
            Some(PersistedTimerState {
                volume: VolumeLevel::High,
                ..Default::default()
            }),
            Box::new(clock.clone()),
        );

        engine.apply_repeat_preset(20, 10, 2);
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatReady);
        engine.press_start_stop();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatWorkRun);
        assert_eq!(engine.get_snapshot().display_repeat_count, Some(2));

        clock.advance(20_000.0);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatPhaseAlarm);

        clock.advance(ALARM_PHASE_SWITCH_MS as f64);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatBreakRun);

        clock.advance(10_000.0);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatPhaseAlarm);

        clock.advance(ALARM_PHASE_SWITCH_MS as f64);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatWorkRun);
        assert_eq!(engine.get_snapshot().display_repeat_count, Some(1));

        clock.advance(20_000.0);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::RepeatDoneAlarm);
    }

    #[test]
    fn short_reset_keeps_countdown_time_even_after_alarm_auto_return() {
        let clock = FakeClock::new();
        let mut engine = TimerEngine::with_clock(
            Some(PersistedTimerState {
                volume: VolumeLevel::High,
                ..Default::default()
            }),
            Box::new(clock.clone()),
        );

        engine.set_normal_time_directly(60);
        engine.press_start_stop();
        clock.advance(60_000.0);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalAlarmCd);

        // Let alarm finish automatically without pressing Stop -> returns to NormalSet (01:00)
        clock.advance(ALARM_COMPLETE_MS as f64);
        engine.tick();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalSet);
        assert_eq!(engine.get_snapshot().display_minutes, 1);

        // Short reset on NormalSet keeps 01:00 instead of clearing to 00:00 (countup)
        let (changed, evs) = engine.press_reset();
        assert!(!changed);
        assert!(evs.is_empty());
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalSet);
        assert_eq!(engine.get_snapshot().display_minutes, 1);

        // Pressing start starts countdown (not countup)
        engine.press_start_stop();
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalCountdownRun);

        // All-reset clears to 00:00 (NormalIdle)
        let (changed, _) = engine.press_all_reset();
        assert!(changed);
        assert_eq!(engine.get_snapshot().state, TimerStateKind::NormalIdle);
        assert_eq!(engine.get_snapshot().display_minutes, 0);
    }
}
