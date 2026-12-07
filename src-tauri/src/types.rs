use serde::{Deserialize, Serialize};

pub const MAX_COUNTDOWN_SECONDS: u32 = 199 * 60 + 59; // 199分59秒 = 11999秒
pub const MAX_COUNTUP_SECONDS: u32 = 199 * 60 + 59; // 199分59秒 = 11999秒
pub const MAX_REPEAT_COUNT: u32 = 99;
pub const MIN_REPEAT_COUNT: u32 = 1;
pub const ALARM_COMPLETE_MS: u64 = 10_000;
pub const ALARM_PHASE_SWITCH_MS: u64 = 3_000;
pub const COUNTUP_MS_PER_BAR: u64 = 600_000; // 約10分 (600秒)
pub const TOTAL_BARS: u32 = 20;

pub const BAR_DEFAULT_THICKNESS: u32 = 10;
pub const BAR_MIN_THICKNESS: u32 = 4;
pub const BAR_MAX_THICKNESS: u32 = 32;

pub const CONTROL_WIDTH: i32 = 560;
pub const CONTROL_HEIGHT: i32 = 520;
pub const TIMER_WIDTH: i32 = 220;
pub const TIMER_HEIGHT: i32 = 50;
pub const TIMER_MARGIN_RIGHT: i32 = 14;
pub const TIMER_MARGIN_BOTTOM: i32 = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimerMode {
    Normal,
    Repeat,
}

impl Default for TimerMode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VolumeLevel {
    High,
    Low,
    Mute,
}

impl Default for VolumeLevel {
    fn default() -> Self {
        Self::Low
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BodyColor {
    Black,
    White,
}

impl Default for BodyColor {
    fn default() -> Self {
        Self::Black
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BarPosition {
    Top,
    Bottom,
}

impl Default for BarPosition {
    fn default() -> Self {
        Self::Top
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DialUnit {
    Seconds,
    Minutes,
}

impl Default for DialUnit {
    fn default() -> Self {
        Self::Minutes
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RepeatPhase {
    Work,
    Break,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BarDirection {
    Countdown,
    Countup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimerStateKind {
    NormalIdle,
    NormalSet,
    NormalCountdownRun,
    NormalCountdownPause,
    NormalCountupRun,
    NormalCountupPause,
    NormalAlarmCd,
    NormalAlarmCu,
    RepeatInit,
    RepeatSetWork,
    RepeatSetBreak,
    RepeatSetCount,
    RepeatReady,
    RepeatWorkRun,
    RepeatBreakRun,
    RepeatPause,
    RepeatPhaseAlarm,
    RepeatDoneAlarm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AlarmKind {
    Complete,
    PhaseSwitch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineEvent {
    ButtonBeep,
    VolumeSample {
        volume: VolumeLevel,
    },
    HalfNotify {
        phase_label: &'static str,
    },
    AlarmStart {
        kind: AlarmKind,
        duration_ms: u64,
        title: String,
        body: String,
    },
    AlarmStop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedTimerState {
    pub mode: TimerMode,
    pub normal_set_seconds: u32,
    pub repeat_work_seconds: u32,
    pub repeat_break_seconds: u32,
    pub repeat_count: u32,
    pub repeat_configured: bool,
    pub half_notify_enabled: bool,
    pub volume: VolumeLevel,
}

impl Default for PersistedTimerState {
    fn default() -> Self {
        Self {
            mode: TimerMode::Normal,
            normal_set_seconds: 0,
            repeat_work_seconds: 0,
            repeat_break_seconds: 0,
            repeat_count: 1,
            repeat_configured: false,
            half_notify_enabled: false,
            volume: VolumeLevel::Low,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: i64,
    pub label: String,
    pub is_primary: bool,
    pub width: i32,
    pub height: i32,
    pub x: i32,
    pub y: i32,
    #[serde(default)]
    pub work_x: i32,
    #[serde(default)]
    pub work_y: i32,
    #[serde(default)]
    pub work_width: i32,
    #[serde(default)]
    pub work_height: i32,
    #[serde(default = "default_scale")]
    pub scale_factor: u32, // percentage e.g. 100, 125, 150
}

fn default_scale() -> u32 {
    100
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point2D {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopSettings {
    pub body_color: BodyColor,
    pub always_on_top: bool,
    pub compact_controls: bool,
    pub auto_hide_control_on_start: bool,
    pub bar_position: BarPosition,
    pub bar_display_id: Option<i64>,
    pub bar_thickness: u32,
    pub bar_opacity: f64,
    pub timer_opacity: f64,
    pub os_notification: bool,
    pub flash_taskbar: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_bounds: Option<WindowBounds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timer_position: Option<Point2D>,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            body_color: BodyColor::Black,
            always_on_top: true,
            compact_controls: false,
            auto_hide_control_on_start: false,
            bar_position: BarPosition::Top,
            bar_display_id: None,
            bar_thickness: BAR_DEFAULT_THICKNESS,
            bar_opacity: 0.9,
            timer_opacity: 0.85,
            os_notification: true,
            flash_taskbar: true,
            window_bounds: None,
            timer_position: None,
        }
    }
}

impl DesktopSettings {
    pub fn sanitize(&mut self) {
        self.bar_thickness = self
            .bar_thickness
            .clamp(BAR_MIN_THICKNESS, BAR_MAX_THICKNESS);
        self.bar_opacity = sanitize_opacity(self.bar_opacity, 0.9);
        self.timer_opacity = sanitize_opacity(self.timer_opacity, 0.85);
    }
}

pub fn sanitize_opacity(val: f64, fallback: f64) -> f64 {
    if !val.is_finite() {
        return fallback;
    }
    ((val * 100.0).round() / 100.0).clamp(0.15, 1.0)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FullAppConfig {
    pub timer: PersistedTimerState,
    pub desktop: DesktopSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimerSnapshot {
    pub mode: TimerMode,
    pub state: TimerStateKind,
    pub display_minutes: u32,
    pub display_seconds: u32,
    pub lit_bars: u32,
    pub bar_progress: f64,
    pub remaining_ms: u64,
    pub elapsed_ms: u64,
    pub total_ms: u64,
    pub bar_direction: BarDirection,
    pub active_dial_unit: Option<DialUnit>,
    pub blink_time: bool,
    pub blink_repeat_count: bool,
    pub repeat_icon: Option<RepeatPhase>,
    pub display_repeat_count: Option<u32>,
    pub show_half_notify_icon: bool,
    pub half_notify_enabled: bool,
    pub show_mute_icon: bool,
    pub volume: VolumeLevel,
    pub can_switch_mode: bool,
    pub can_adjust: bool,
    pub is_running: bool,
    pub is_alarming: bool,
    pub status_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlaySyncPayload {
    pub snapshot: TimerSnapshot,
    pub desktop: DesktopSettings,
    pub synced_at_epoch_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialControlState {
    pub snapshot: TimerSnapshot,
    pub desktop: DesktopSettings,
    pub displays: Vec<DisplayInfo>,
    pub synced_at_epoch_ms: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPatch {
    pub body_color: Option<BodyColor>,
    pub always_on_top: Option<bool>,
    pub auto_hide_control_on_start: Option<bool>,
    pub bar_position: Option<BarPosition>,
    /// Outer Option: field present in patch; Inner Option: None = primary auto, Some(id) = display id
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub bar_display_id: Option<Option<i64>>,
    pub bar_thickness: Option<u32>,
    pub bar_opacity: Option<f64>,
    pub timer_opacity: Option<f64>,
    pub os_notification: Option<bool>,
    pub flash_taskbar: Option<bool>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}
