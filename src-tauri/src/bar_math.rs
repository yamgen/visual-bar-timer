use crate::types::{COUNTUP_MS_PER_BAR, MAX_COUNTUP_SECONDS, TOTAL_BARS};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarZoneColor {
    None,
    Red,
    Yellow,
    Green,
    Blue,
}

pub fn get_progress_zone_color(ratio: f64) -> BarZoneColor {
    if !ratio.is_finite() || ratio <= 0.0 {
        BarZoneColor::None
    } else if ratio <= 0.25 {
        BarZoneColor::Red
    } else if ratio <= 0.5 {
        BarZoneColor::Yellow
    } else if ratio <= 0.75 {
        BarZoneColor::Green
    } else {
        BarZoneColor::Blue
    }
}

pub fn compute_countdown_bars(remaining_ms: u64, total_ms: u64) -> u32 {
    if total_ms == 0 || remaining_ms == 0 {
        return 0;
    }
    let ratio = remaining_ms as f64 / total_ms as f64;
    let raw = (ratio * TOTAL_BARS as f64).ceil() as u32;
    raw.clamp(1, TOTAL_BARS)
}

pub fn compute_countup_bars(elapsed_ms: u64) -> u32 {
    if elapsed_ms == 0 {
        return 0;
    }
    let max_ms = (MAX_COUNTUP_SECONDS as u64) * 1000;
    if elapsed_ms >= max_ms {
        return TOTAL_BARS;
    }
    ((elapsed_ms / COUNTUP_MS_PER_BAR) as u32).min(TOTAL_BARS)
}

pub fn compute_countdown_progress(remaining_ms: u64, total_ms: u64) -> f64 {
    if total_ms == 0 || remaining_ms == 0 {
        return 0.0;
    }
    (remaining_ms as f64 / total_ms as f64).clamp(0.0, 1.0)
}

pub fn compute_countup_progress(elapsed_ms: u64) -> f64 {
    if elapsed_ms == 0 {
        return 0.0;
    }
    let max_ms = (MAX_COUNTUP_SECONDS as f64) * 1000.0;
    (elapsed_ms as f64 / max_ms).clamp(0.0, 1.0)
}

pub fn split_minutes_seconds(total_seconds: u32) -> (u32, u32) {
    (total_seconds / 60, total_seconds % 60)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BarPixelUpdateDecision {
    pub should_update: bool,
    pub next_px: f64,
    pub clamped_ratio: f64,
}

const ENDPOINT_EPSILON: f64 = 0.0001;
const ENDPOINT_PX_EPSILON: f64 = 0.001;

pub fn should_update_bar_render(
    prev_px: Option<f64>,
    next_ratio: f64,
    width_px: u32,
    force_update: bool,
    min_delta_px: f64,
) -> BarPixelUpdateDecision {
    let clamped_ratio = if next_ratio.is_finite() {
        next_ratio.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let effective_width = if width_px > 0 { width_px as f64 } else { 1000.0 };
    let next_px = clamped_ratio * effective_width;

    if force_update || prev_px.is_none() {
        return BarPixelUpdateDecision {
            should_update: true,
            next_px,
            clamped_ratio,
        };
    }

    let delta_px = (next_px - prev_px.unwrap()).abs();
    let at_endpoint =
        clamped_ratio <= ENDPOINT_EPSILON || clamped_ratio >= 1.0 - ENDPOINT_EPSILON;

    if at_endpoint && delta_px > ENDPOINT_PX_EPSILON {
        return BarPixelUpdateDecision {
            should_update: true,
            next_px,
            clamped_ratio,
        };
    }

    BarPixelUpdateDecision {
        should_update: delta_px >= min_delta_px,
        next_px,
        clamped_ratio,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn countdown_bars_match_vbt20_spec() {
        let total = 60 * 60 * 1000;
        assert_eq!(compute_countdown_bars(total, total), 20);
        assert_eq!(compute_countdown_bars(57 * 60 * 1000 + 1, total), 20);
        assert_eq!(compute_countdown_bars(57 * 60 * 1000, total), 19);
        assert_eq!(compute_countdown_bars(30 * 60 * 1000, total), 10);
        assert_eq!(compute_countdown_bars(15 * 60 * 1000, total), 5);
        assert_eq!(compute_countdown_bars(1000, total), 1);
        assert_eq!(compute_countdown_bars(0, total), 0);
    }

    #[test]
    fn countup_bars_match_vbt20_spec() {
        assert_eq!(compute_countup_bars(0), 0);
        assert_eq!(compute_countup_bars(599_000), 0);
        assert_eq!(compute_countup_bars(600_000), 1);
        assert_eq!(compute_countup_bars(100 * 60 * 1000), 10);
        assert_eq!(compute_countup_bars(190 * 60 * 1000), 19);
        assert_eq!(
            compute_countup_bars((MAX_COUNTUP_SECONDS as u64) * 1000),
            20
        );
    }

    #[test]
    fn pixel_diff_skip_skips_subpixel_moves() {
        let first = should_update_bar_render(None, 1.0, 1920, false, 1.0);
        assert!(first.should_update);
        let after_1s = should_update_bar_render(Some(first.next_px), 3599.0 / 3600.0, 1920, false, 1.0);
        assert!(!after_1s.should_update);
        let after_2s = should_update_bar_render(Some(first.next_px), 3598.0 / 3600.0, 1920, false, 1.0);
        assert!(after_2s.should_update);
        let to_zero = should_update_bar_render(Some(0.4), 0.0, 1920, false, 1.0);
        assert!(to_zero.should_update);
    }
}
