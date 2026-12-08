use tiny_skia::{
    Color, FillRule, GradientStop, LineCap, LineJoin, LinearGradient, Paint, Path, PathBuilder,
    Pixmap, Point, Rect, SpreadMode, Stroke, Transform,
};

use crate::bar_math::{get_progress_zone_color, BarZoneColor};
use crate::types::{
    BarDirection, BarPosition, BodyColor, RepeatPhase, TimerSnapshot, TIMER_HEIGHT, TIMER_WIDTH,
};

pub const BTN_TOGGLE_RECT: (f32, f32, f32, f32) = (118.0, 11.0, 28.0, 28.0);
pub const BTN_RESET_RECT: (f32, f32, f32, f32) = (150.0, 11.0, 28.0, 28.0);
pub const BTN_SETTINGS_RECT: (f32, f32, f32, f32) = (182.0, 11.0, 28.0, 28.0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CornerHoverTarget {
    None,
    Pill,
    ToggleBtn,
    ResetBtn,
    SettingsBtn,
}

#[derive(Debug, Clone)]
pub struct BarRenderState {
    pub ratio: f64,
    pub is_moving: bool,
    pub is_alarming: bool,
    pub alarm_pulse: f32, // 0.0..1.0
    pub bar_position: BarPosition,
    pub bar_thickness_logical: u32,
    pub bar_opacity: f32,
    pub dpi_scale: f32,
}

#[derive(Debug, Clone)]
pub struct CornerRenderState {
    pub snapshot: TimerSnapshot,
    pub body_color: BodyColor,
    pub timer_opacity: f32,
    pub hover: CornerHoverTarget,
    pub is_dragging: bool,
    pub alarm_pulse: f32, // 0.0..1.0
    pub blink_on: bool,
}

pub fn hit_test_corner_logical(lx: f32, ly: f32) -> CornerHoverTarget {
    if lx < 0.0 || ly < 0.0 || lx > TIMER_WIDTH as f32 || ly > TIMER_HEIGHT as f32 {
        return CornerHoverTarget::None;
    }
    if point_in_rect(lx, ly, BTN_TOGGLE_RECT) {
        return CornerHoverTarget::ToggleBtn;
    }
    if point_in_rect(lx, ly, BTN_RESET_RECT) {
        return CornerHoverTarget::ResetBtn;
    }
    if point_in_rect(lx, ly, BTN_SETTINGS_RECT) {
        return CornerHoverTarget::SettingsBtn;
    }
    CornerHoverTarget::Pill
}

fn point_in_rect(x: f32, y: f32, r: (f32, f32, f32, f32)) -> bool {
    x >= r.0 && x <= r.0 + r.2 && y >= r.1 && y <= r.1 + r.3
}

fn rgba(r: u8, g: u8, b: u8, a: f32) -> Color {
    Color::from_rgba(
        r as f32 / 255.0,
        g as f32 / 255.0,
        b as f32 / 255.0,
        a.clamp(0.0, 1.0),
    )
    .unwrap_or(Color::TRANSPARENT)
}

fn zone_rgb(zone: BarZoneColor) -> (u8, u8, u8) {
    match zone {
        BarZoneColor::Red => (255, 69, 58),
        BarZoneColor::Yellow => (255, 214, 10),
        BarZoneColor::Green => (50, 215, 75),
        BarZoneColor::Blue => (24, 160, 251),
        BarZoneColor::None => (148, 163, 184),
    }
}

fn apply_global_opacity(pixmap: &mut Pixmap, opacity: f32) {
    let op = opacity.clamp(0.0, 1.0);
    if (op - 1.0).abs() < 0.001 {
        return;
    }
    let scale = (op * 256.0).round() as u32;
    for byte in pixmap.data_mut().iter_mut() {
        *byte = ((*byte as u32 * scale + 128) >> 8) as u8;
    }
}

/// Swizzles tiny-skia premultiplied RGBA8888 into Win32 UpdateLayeredWindow premultiplied BGRA8888.
pub fn swizzle_rgba_to_bgra(src: &[u8], dst: &mut [u8]) {
    let len = src.len().min(dst.len());
    let mut i = 0;
    while i + 3 < len {
        dst[i] = src[i + 2];     // B
        dst[i + 1] = src[i + 1]; // G
        dst[i + 2] = src[i];     // R
        dst[i + 3] = src[i + 3]; // A
        i += 4;
    }
}

fn rounded_rect_path(x: f32, y: f32, w: f32, h: f32, radius: f32) -> Option<Path> {
    let r = radius.min(w * 0.5).min(h * 0.5).max(0.0);
    let mut pb = PathBuilder::new();
    let k = r * 0.552_284_8;
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + k, y, x + w, y + r - k, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    pb.close();
    pb.finish()
}

pub fn render_bar_pixmap(width: u32, height: u32, state: &BarRenderState) -> Option<Pixmap> {
    if width == 0 || height == 0 {
        return None;
    }
    let mut pixmap = Pixmap::new(width, height)?;
    let w = width as f32;
    let h = height as f32;
    let scale = state.dpi_scale.max(0.5);

    let bar_h = ((state.bar_thickness_logical as f32) * scale)
        .round()
        .clamp(2.0, h);
    let bar_y = match state.bar_position {
        BarPosition::Top => 0.0,
        BarPosition::Bottom => (h - bar_h).max(0.0),
    };

    let clamped = if state.ratio.is_finite() {
        state.ratio.clamp(0.0, 1.0) as f32
    } else {
        0.0
    };
    let is_empty = clamped <= 0.0001 && !state.is_alarming;

    // 1. Track background
    let mut track_paint = Paint::default();
    if state.is_alarming {
        let a = 0.15 + (0.88 - 0.15) * state.alarm_pulse.clamp(0.0, 1.0);
        track_paint.set_color(rgba(255, 69, 58, a));
    } else if is_empty {
        track_paint.set_color(rgba(10, 12, 16, 0.36 * 0.18));
    } else {
        track_paint.set_color(rgba(10, 12, 16, 0.36));
    }
    if let Some(track_rect) = Rect::from_xywh(0.0, bar_y, w, bar_h) {
        pixmap.fill_rect(track_rect, &track_paint, Transform::identity(), None);
    }

    // Subtle edge highlight line
    let edge_y = match state.bar_position {
        BarPosition::Top => (bar_y + bar_h - 1.0).max(bar_y),
        BarPosition::Bottom => bar_y,
    };
    if let Some(edge_rect) = Rect::from_xywh(0.0, edge_y, w, 1.0) {
        let mut edge_paint = Paint::default();
        let edge_alpha = if is_empty { 0.09 * 0.18 } else { 0.09 };
        edge_paint.set_color(rgba(255, 255, 255, edge_alpha));
        pixmap.fill_rect(edge_rect, &edge_paint, Transform::identity(), None);
    }

    // 2. 4-color clipped progress fill
    let fill_w = (clamped * w).clamp(0.0, w);
    if fill_w >= 0.5 {
        if let Some(fill_rect) = Rect::from_xywh(0.0, bar_y, fill_w, bar_h) {
            let stops = vec![
                GradientStop::new(0.0, rgba(255, 69, 58, 0.96)),
                GradientStop::new(0.2485, rgba(255, 69, 58, 0.96)),
                GradientStop::new(0.2515, rgba(255, 214, 10, 0.96)),
                GradientStop::new(0.4985, rgba(255, 214, 10, 0.96)),
                GradientStop::new(0.5015, rgba(50, 215, 75, 0.96)),
                GradientStop::new(0.7485, rgba(50, 215, 75, 0.96)),
                GradientStop::new(0.7515, rgba(24, 160, 251, 0.96)),
                GradientStop::new(1.0, rgba(24, 160, 251, 0.96)),
            ];
            if let Some(shader) = LinearGradient::new(
                Point::from_xy(0.0, bar_y),
                Point::from_xy(w, bar_y),
                stops,
                SpreadMode::Pad,
                Transform::identity(),
            ) {
                let mut paint = Paint::default();
                paint.shader = shader;
                pixmap.fill_rect(fill_rect, &paint, Transform::identity(), None);
            }

            // Gloss overlay
            let gloss_stops = vec![
                GradientStop::new(0.0, rgba(255, 255, 255, 0.28)),
                GradientStop::new(0.45, rgba(255, 255, 255, 0.04)),
                GradientStop::new(1.0, rgba(0, 0, 0, 0.16)),
            ];
            if let Some(gloss) = LinearGradient::new(
                Point::from_xy(0.0, bar_y),
                Point::from_xy(0.0, bar_y + bar_h),
                gloss_stops,
                SpreadMode::Pad,
                Transform::identity(),
            ) {
                let mut paint = Paint::default();
                paint.shader = gloss;
                pixmap.fill_rect(fill_rect, &paint, Transform::identity(), None);
            }

            // 20-division (5%) and 4-zone (25%) tick marks
            let mut minor_paint = Paint::default();
            minor_paint.set_color(rgba(0, 0, 0, 0.16));
            let mut major_paint = Paint::default();
            major_paint.set_color(rgba(0, 0, 0, 0.34));
            let tick_w = (1.0 * scale).max(1.0);
            for i in 1..20 {
                let tx = (w * (i as f32 / 20.0)).round() - tick_w;
                if tx >= fill_w {
                    break;
                }
                if tx > 0.0 {
                    if let Some(tr) = Rect::from_xywh(tx, bar_y, tick_w.min(fill_w - tx), bar_h) {
                        let p = if i % 5 == 0 { &major_paint } else { &minor_paint };
                        pixmap.fill_rect(tr, p, Transform::identity(), None);
                    }
                }
            }
        }
    }

    // 3. Moving leading tip highlight
    if state.is_moving && clamped > 0.002 && clamped < 0.998 {
        let tip_w = (3.5 * scale).max(3.0);
        let tip_x = (fill_w - tip_w + 1.0).max(0.0);
        if let Some(tip_rect) = Rect::from_xywh(tip_x, bar_y, tip_w.min(w - tip_x), bar_h) {
            let tip_stops = vec![
                GradientStop::new(0.0, rgba(255, 255, 255, 0.0)),
                GradientStop::new(1.0, rgba(255, 255, 255, 0.92)),
            ];
            if let Some(shader) = LinearGradient::new(
                Point::from_xy(tip_x, bar_y),
                Point::from_xy(tip_x + tip_w, bar_y),
                tip_stops,
                SpreadMode::Pad,
                Transform::identity(),
            ) {
                let mut paint = Paint::default();
                paint.shader = shader;
                pixmap.fill_rect(tip_rect, &paint, Transform::identity(), None);
            }
        }
    }

    apply_global_opacity(&mut pixmap, state.bar_opacity);
    Some(pixmap)
}

// 7-segment polygon coordinates matching src/ui/sevenSegment.ts (viewBox 0 0 28 50 / 0 0 12 50)
fn digit_segments(ch: char) -> &'static [u8] {
    match ch {
        '0' => &[0, 1, 2, 3, 4, 5],
        '1' => &[1, 2],
        '2' => &[0, 1, 6, 4, 3],
        '3' => &[0, 1, 6, 2, 3],
        '4' => &[5, 6, 1, 2],
        '5' => &[0, 5, 6, 2, 3],
        '6' => &[0, 5, 6, 2, 3, 4],
        '7' => &[0, 1, 2],
        '8' => &[0, 1, 2, 3, 4, 5, 6],
        '9' => &[0, 1, 2, 3, 5, 6],
        _ => &[],
    }
}

const SEG_POLYS: [&[(f32, f32)]; 7] = [
    &[(5.0, 2.0), (23.0, 2.0), (20.0, 6.0), (8.0, 6.0)],                              // a
    &[(24.0, 3.0), (26.0, 5.0), (25.0, 23.0), (22.0, 25.0), (20.0, 22.0), (21.0, 6.0)], // b
    &[(22.0, 26.0), (25.0, 28.0), (24.0, 45.0), (22.0, 47.0), (19.0, 43.0), (20.0, 28.0)], // c
    &[(7.0, 44.0), (19.0, 44.0), (22.0, 48.0), (4.0, 48.0)],                          // d
    &[(4.0, 28.0), (7.0, 26.0), (8.0, 28.0), (7.0, 43.0), (3.0, 47.0), (2.0, 45.0)],  // e
    &[(5.0, 3.0), (8.0, 6.0), (7.0, 22.0), (4.0, 25.0), (2.0, 23.0), (3.0, 5.0)],     // f
    &[(6.0, 23.0), (21.0, 23.0), (23.0, 25.0), (21.0, 27.0), (6.0, 27.0), (4.0, 25.0)], // g
];

const HUNDREDS_POLYS: [(u8, &[(f32, f32)]); 2] = [
    (1, &[(7.0, 3.0), (10.0, 5.0), (9.0, 23.0), (6.0, 25.0), (4.0, 22.0), (5.0, 6.0)]),
    (2, &[(6.0, 26.0), (9.0, 28.0), (8.0, 45.0), (6.0, 47.0), (3.0, 43.0), (4.0, 28.0)]),
];

fn poly_path(pts: &[(f32, f32)]) -> Option<Path> {
    let mut pb = PathBuilder::new();
    let (x0, y0) = *pts.first()?;
    pb.move_to(x0, y0);
    for &(x, y) in &pts[1..] {
        pb.line_to(x, y);
    }
    pb.close();
    pb.finish()
}

fn draw_seven_seg_digit(
    pixmap: &mut Pixmap,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    narrow: bool,
    ch: char,
    color_on: Color,
    color_off: Color,
    dpi_scale: f32,
) {
    let active = digit_segments(ch);
    let (vb_w, vb_h) = if narrow { (12.0, 50.0) } else { (28.0, 50.0) };
    let sx = (w / vb_w) * dpi_scale;
    let sy = (h / vb_h) * dpi_scale;
    let xf = Transform::from_row(sx, 0.0, 0.0, sy, x * dpi_scale, y * dpi_scale);

    let mut paint_on = Paint::default();
    paint_on.set_color(color_on);
    paint_on.anti_alias = true;

    let mut paint_off = Paint::default();
    paint_off.set_color(color_off);
    paint_off.anti_alias = true;

    if narrow {
        for &(seg_idx, pts) in &HUNDREDS_POLYS {
            if let Some(path) = poly_path(pts) {
                let p = if active.contains(&seg_idx) {
                    &paint_on
                } else {
                    &paint_off
                };
                pixmap.fill_path(&path, p, FillRule::Winding, xf, None);
            }
        }
    } else {
        for (seg_idx, pts) in SEG_POLYS.iter().enumerate() {
            if let Some(path) = poly_path(pts) {
                let p = if active.contains(&(seg_idx as u8)) {
                    &paint_on
                } else {
                    &paint_off
                };
                pixmap.fill_path(&path, p, FillRule::Winding, xf, None);
            }
        }
    }
}

fn stroke_segments(
    pixmap: &mut Pixmap,
    segs: &[&[(f32, f32)]],
    color: Color,
    stroke_width: f32,
    xf: Transform,
) {
    let mut pb = PathBuilder::new();
    for poly in segs {
        if let Some(&(x0, y0)) = poly.first() {
            pb.move_to(x0, y0);
            for &(x, y) in &poly[1..] {
                pb.line_to(x, y);
            }
        }
    }
    if let Some(path) = pb.finish() {
        let mut paint = Paint::default();
        paint.set_color(color);
        paint.anti_alias = true;
        let stroke = Stroke {
            width: stroke_width,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };
        pixmap.stroke_path(&path, &paint, &stroke, xf, None);
    }
}

/// Crisp vector mini-glyph renderer for M, S, U, P, ×, /, 0-9 (unit box 0..6 x 0..8)
fn draw_mini_char(pixmap: &mut Pixmap, ch: char, x: f32, y: f32, size: f32, color: Color, dpi: f32) {
    let s = (size / 8.0) * dpi;
    let xf = Transform::from_row(s, 0.0, 0.0, s, x * dpi, y * dpi);
    let sw = 1.45;
    match ch {
        'M' => stroke_segments(
            pixmap,
            &[&[(0.5, 7.5), (0.5, 0.8), (3.2, 5.0), (5.9, 0.8), (5.9, 7.5)]],
            color,
            sw,
            xf,
        ),
        'S' => stroke_segments(
            pixmap,
            &[&[
                (5.2, 1.5),
                (3.8, 0.6),
                (1.6, 0.8),
                (0.8, 2.1),
                (1.4, 3.5),
                (4.6, 4.4),
                (5.4, 5.8),
                (4.6, 7.2),
                (2.0, 7.5),
                (0.8, 6.6),
            ]],
            color,
            sw,
            xf,
        ),
        'U' => stroke_segments(
            pixmap,
            &[&[(0.8, 0.8), (0.8, 5.6), (1.8, 7.3), (4.2, 7.3), (5.2, 5.6), (5.2, 0.8)]],
            color,
            sw,
            xf,
        ),
        'P' => stroke_segments(
            pixmap,
            &[
                &[(0.9, 7.4), (0.9, 0.8), (4.0, 0.8), (5.2, 1.8), (5.2, 3.4), (4.0, 4.4), (0.9, 4.4)],
            ],
            color,
            sw,
            xf,
        ),
        'x' | '×' => stroke_segments(
            pixmap,
            &[&[(1.0, 2.0), (5.0, 6.2)], &[(5.0, 2.0), (1.0, 6.2)]],
            color,
            sw,
            xf,
        ),
        '/' => stroke_segments(pixmap, &[&[(4.8, 0.8), (1.2, 7.4)]], color, 1.35, xf),
        '0' => stroke_segments(
            pixmap,
            &[&[(1.4, 0.8), (4.6, 0.8), (5.2, 1.8), (5.2, 6.4), (4.6, 7.4), (1.4, 7.4), (0.8, 6.4), (0.8, 1.8), (1.4, 0.8)]],
            color,
            sw,
            xf,
        ),
        '1' => stroke_segments(
            pixmap,
            &[&[(1.6, 2.0), (3.2, 0.8), (3.2, 7.4)], &[(1.6, 7.4), (4.8, 7.4)]],
            color,
            sw,
            xf,
        ),
        '2' => stroke_segments(
            pixmap,
            &[&[(0.9, 2.0), (2.0, 0.8), (4.2, 0.8), (5.2, 2.0), (4.8, 3.6), (0.9, 7.4), (5.2, 7.4)]],
            color,
            sw,
            xf,
        ),
        '3' => stroke_segments(
            pixmap,
            &[&[(1.0, 1.4), (2.2, 0.8), (4.4, 0.8), (5.2, 2.2), (4.2, 3.8), (2.6, 3.9), (4.5, 4.3), (5.2, 5.9), (4.2, 7.4), (1.8, 7.4), (0.9, 6.6)]],
            color,
            sw,
            xf,
        ),
        '4' => stroke_segments(
            pixmap,
            &[&[(4.4, 7.4), (4.4, 0.8), (0.8, 5.2), (5.4, 5.2)]],
            color,
            sw,
            xf,
        ),
        '5' => stroke_segments(
            pixmap,
            &[&[(5.0, 0.8), (1.2, 0.8), (1.0, 3.8), (4.0, 3.6), (5.2, 4.8), (5.0, 6.5), (3.8, 7.4), (1.4, 7.4), (0.9, 6.7)]],
            color,
            sw,
            xf,
        ),
        '6' => stroke_segments(
            pixmap,
            &[&[(4.8, 1.4), (3.4, 0.8), (1.6, 1.2), (0.9, 3.4), (0.9, 6.2), (2.0, 7.4), (4.2, 7.4), (5.2, 6.0), (5.0, 4.4), (3.8, 3.8), (1.1, 4.0)]],
            color,
            sw,
            xf,
        ),
        '7' => stroke_segments(
            pixmap,
            &[&[(0.9, 0.8), (5.2, 0.8), (2.4, 7.4)]],
            color,
            sw,
            xf,
        ),
        '8' => stroke_segments(
            pixmap,
            &[
                &[(1.4, 0.8), (4.6, 0.8), (5.0, 2.2), (4.2, 3.8), (1.8, 3.8), (1.0, 2.2), (1.4, 0.8)],
                &[(1.8, 3.8), (4.2, 3.8), (5.2, 5.4), (4.6, 7.4), (1.4, 7.4), (0.8, 5.4), (1.8, 3.8)],
            ],
            color,
            sw,
            xf,
        ),
        '9' => stroke_segments(
            pixmap,
            &[&[(5.0, 4.0), (2.0, 4.2), (0.9, 3.0), (1.2, 1.4), (2.6, 0.8), (4.4, 1.2), (5.1, 3.0), (5.0, 6.0), (3.6, 7.4), (1.4, 7.2)]],
            color,
            sw,
            xf,
        ),
        _ => {}
    }
}

fn draw_mini_text(pixmap: &mut Pixmap, text: &str, mut x: f32, y: f32, size: f32, color: Color, dpi: f32) {
    let step = size * 0.78;
    for ch in text.chars() {
        draw_mini_char(pixmap, ch, x, y, size, color, dpi);
        x += if ch == '/' { step * 0.75 } else { step };
    }
}

fn draw_work_icon(pixmap: &mut Pixmap, x: f32, y: f32, size: f32, color: Color, dpi: f32) {
    let s = (size / 24.0) * dpi;
    let xf = Transform::from_row(s, 0.0, 0.0, s, x * dpi, y * dpi);
    // Monitor frame + stand
    stroke_segments(
        pixmap,
        &[
            &[(3.0, 4.0), (21.0, 4.0), (21.0, 16.0), (3.0, 16.0), (3.0, 4.0)],
            &[(12.0, 16.0), (12.0, 20.0)],
            &[(8.0, 20.0), (16.0, 20.0)],
        ],
        color,
        2.2,
        xf,
    );
}

fn draw_break_icon(pixmap: &mut Pixmap, x: f32, y: f32, size: f32, color: Color, dpi: f32) {
    let s = (size / 24.0) * dpi;
    let xf = Transform::from_row(s, 0.0, 0.0, s, x * dpi, y * dpi);
    // Coffee cup
    stroke_segments(
        pixmap,
        &[
            &[(4.0, 8.0), (17.0, 8.0), (17.0, 16.0), (14.5, 19.5), (6.5, 19.5), (4.0, 16.0), (4.0, 8.0)],
            &[(17.0, 9.5), (20.5, 9.5), (20.5, 14.0), (17.0, 14.0)],
            &[(8.0, 3.5), (8.0, 5.5)],
            &[(12.5, 3.5), (12.5, 5.5)],
        ],
        color,
        2.1,
        xf,
    );
}

fn draw_mute_icon(pixmap: &mut Pixmap, x: f32, y: f32, size: f32, color: Color, dpi: f32) {
    let s = (size / 24.0) * dpi;
    let xf = Transform::from_row(s, 0.0, 0.0, s, x * dpi, y * dpi);
    stroke_segments(
        pixmap,
        &[
            &[(4.0, 9.0), (8.5, 9.0), (13.0, 5.0), (13.0, 19.0), (8.5, 15.0), (4.0, 15.0), (4.0, 9.0)],
            &[(16.5, 9.0), (21.0, 15.0)],
            &[(21.0, 9.0), (16.5, 15.0)],
        ],
        color,
        2.2,
        xf,
    );
}

fn draw_play_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, color: Color, dpi: f32) {
    let xf = Transform::from_scale(dpi, dpi);
    if let Some(path) = poly_path(&[
        (cx - 3.5, cy - 5.2),
        (cx + 5.2, cy),
        (cx - 3.5, cy + 5.2),
    ]) {
        let mut paint = Paint::default();
        paint.set_color(color);
        paint.anti_alias = true;
        pixmap.fill_path(&path, &paint, FillRule::Winding, xf, None);
    }
}

fn draw_pause_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, color: Color, dpi: f32) {
    let xf = Transform::from_scale(dpi, dpi);
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    for dx in [-4.0f32, 1.2f32] {
        if let Some(path) = rounded_rect_path(cx + dx, cy - 5.0, 2.8, 10.0, 0.9) {
            pixmap.fill_path(&path, &paint, FillRule::Winding, xf, None);
        }
    }
}

fn draw_stop_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, color: Color, dpi: f32) {
    let xf = Transform::from_scale(dpi, dpi);
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    if let Some(path) = rounded_rect_path(cx - 4.5, cy - 4.5, 9.0, 9.0, 1.5) {
        pixmap.fill_path(&path, &paint, FillRule::Winding, xf, None);
    }
}

fn draw_reset_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, color: Color, dpi: f32) {
    let s = (13.5 / 24.0) * dpi;
    let xf = Transform::from_row(s, 0.0, 0.0, s, (cx - 6.75) * dpi, (cy - 6.75) * dpi);

    // Counter-clockwise ~280-degree circular arc centered at (12, 12), r = 7.8
    let mut pb = PathBuilder::new();
    let r = 7.8f32;
    let start_ang = -2.48f32; // upper-left (~10:30)
    let end_ang = 2.42f32;    // lower-left (~7:30)
    let steps = 20;
    for i in 0..=steps {
        let t = i as f32 / steps as f32;
        let ang = start_ang + (end_ang - start_ang) * t;
        let x = 12.0 + r * ang.cos();
        let y = 12.0 + r * ang.sin();
        if i == 0 {
            pb.move_to(x, y);
        } else {
            pb.line_to(x, y);
        }
    }
    // Arrowhead at start of arc (pointing counter-clockwise)
    let ax = 12.0 + r * start_ang.cos();
    let ay = 12.0 + r * start_ang.sin();
    pb.move_to(ax - 0.3, ay - 4.4);
    pb.line_to(ax - 0.3, ay + 0.3);
    pb.line_to(ax + 4.4, ay + 0.3);

    if let Some(path) = pb.finish() {
        let mut paint = Paint::default();
        paint.set_color(color);
        paint.anti_alias = true;
        let stroke = Stroke {
            width: 2.35,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };
        pixmap.stroke_path(&path, &paint, &stroke, xf, None);
    }
}

fn draw_settings_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, color: Color, dpi: f32) {
    let xf = Transform::from_scale(dpi, dpi);
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    let stroke = Stroke {
        width: 1.75,
        line_cap: LineCap::Round,
        ..Stroke::default()
    };

    // Center ring
    let mut ring = PathBuilder::new();
    ring.push_circle(cx, cy, 3.2);
    if let Some(path) = ring.finish() {
        pixmap.stroke_path(&path, &paint, &stroke, xf, None);
    }

    // 8 gear teeth
    let mut teeth = PathBuilder::new();
    for i in 0..8 {
        let angle = (i as f32) * std::f32::consts::FRAC_PI_4;
        let (sin_a, cos_a) = angle.sin_cos();
        teeth.move_to(cx + cos_a * 4.2, cy + sin_a * 4.2);
        teeth.line_to(cx + cos_a * 6.0, cy + sin_a * 6.0);
    }
    if let Some(path) = teeth.finish() {
        pixmap.stroke_path(&path, &paint, &stroke, xf, None);
    }
}

pub fn render_timer_pixmap(scale: f32, state: &CornerRenderState) -> Option<Pixmap> {
    let dpi = scale.clamp(0.75, 4.0);
    let phys_w = ((TIMER_WIDTH as f32) * dpi).round() as u32;
    let phys_h = ((TIMER_HEIGHT as f32) * dpi).round() as u32;
    let mut pixmap = Pixmap::new(phys_w, phys_h)?;
    let xf = Transform::from_scale(dpi, dpi);

    let is_white = state.body_color == BodyColor::White;
    let is_hovered = state.hover != CornerHoverTarget::None && !state.is_dragging;
    let snap = &state.snapshot;

    // 1. Pill background & border
    let bg_color = if is_white {
        if is_hovered {
            rgba(248, 250, 253, 0.94)
        } else {
            rgba(248, 250, 253, 0.78)
        }
    } else if is_hovered {
        rgba(12, 15, 22, 0.90)
    } else {
        rgba(12, 15, 22, 0.72)
    };

    let border_color = if snap.is_alarming {
        let a = 0.35 + (0.95 - 0.35) * state.alarm_pulse.clamp(0.0, 1.0);
        rgba(255, 69, 58, a)
    } else if is_white {
        rgba(15, 23, 42, 0.20)
    } else {
        rgba(255, 255, 255, 0.18)
    };

    if let Some(pill_path) = rounded_rect_path(0.5, 0.5, TIMER_WIDTH as f32 - 1.0, TIMER_HEIGHT as f32 - 1.0, 12.0) {
        let mut fill_paint = Paint::default();
        fill_paint.set_color(bg_color);
        fill_paint.anti_alias = true;
        pixmap.fill_path(&pill_path, &fill_paint, FillRule::Winding, xf, None);

        let mut stroke_paint = Paint::default();
        stroke_paint.set_color(border_color);
        stroke_paint.anti_alias = true;
        let stroke = Stroke {
            width: if snap.is_alarming { 1.5 } else { 1.0 },
            ..Stroke::default()
        };
        pixmap.stroke_path(&pill_path, &stroke_paint, &stroke, xf, None);
    }

    // 2. Left color-zone accent bar
    let zone = if snap.is_alarming {
        BarZoneColor::Red
    } else {
        get_progress_zone_color(snap.bar_progress)
    };
    let (zr, zg, zb) = zone_rgb(zone);
    let accent_alpha = if zone == BarZoneColor::None { 0.42 } else { 0.96 };
    if let Some(accent_path) = rounded_rect_path(9.0, 11.0, 3.5, 28.0, 1.75) {
        let mut paint = Paint::default();
        paint.set_color(rgba(zr, zg, zb, accent_alpha));
        paint.anti_alias = true;
        pixmap.fill_path(&accent_path, &paint, FillRule::Winding, xf, None);
    }

    // 3. 5-digit 7-segment timer display
    let digit_alpha = if snap.blink_time && !state.blink_on {
        0.18
    } else {
        0.96
    };
    let digit_on = if is_white {
        rgba(17, 24, 39, digit_alpha)
    } else {
        rgba(245, 248, 252, digit_alpha)
    };
    let digit_off = if is_white {
        rgba(15, 23, 42, 0.08)
    } else {
        rgba(255, 255, 255, 0.07)
    };
    let unit_color = if is_white {
        rgba(17, 24, 39, 0.68)
    } else {
        rgba(244, 247, 251, 0.72)
    };

    let clamped_min = snap.display_minutes.min(199);
    let clamped_sec = snap.display_seconds.min(59);
    let h_ch = if clamped_min >= 100 { '1' } else { ' ' };
    let m_tens = char::from_digit((clamped_min % 100) / 10, 10).unwrap_or('0');
    let m_ones = char::from_digit(clamped_min % 10, 10).unwrap_or('0');
    let s_tens = char::from_digit(clamped_sec / 10, 10).unwrap_or('0');
    let s_ones = char::from_digit(clamped_sec % 10, 10).unwrap_or('0');

    draw_seven_seg_digit(&mut pixmap, 19.0, 11.0, 7.0, 28.0, true, h_ch, digit_on, digit_off, dpi);
    draw_seven_seg_digit(&mut pixmap, 28.0, 11.0, 15.5, 28.0, false, m_tens, digit_on, digit_off, dpi);
    draw_seven_seg_digit(&mut pixmap, 45.5, 11.0, 15.5, 28.0, false, m_ones, digit_on, digit_off, dpi);
    draw_mini_char(&mut pixmap, 'M', 63.5, 30.5, 7.5, unit_color, dpi);

    draw_seven_seg_digit(&mut pixmap, 74.5, 11.0, 15.5, 28.0, false, s_tens, digit_on, digit_off, dpi);
    draw_seven_seg_digit(&mut pixmap, 92.0, 11.0, 15.5, 28.0, false, s_ones, digit_on, digit_off, dpi);
    draw_mini_char(&mut pixmap, 'S', 110.0, 30.5, 7.5, unit_color, dpi);

    // 4. Right meta column (phase / repeat / UP / 1/2 / mute)
    let work_color = if is_white {
        rgba(194, 94, 0, 1.0)
    } else {
        rgba(255, 159, 10, 1.0)
    };
    let break_color = if is_white {
        rgba(3, 105, 161, 1.0)
    } else {
        rgba(56, 189, 248, 1.0)
    };
    let half_color = if is_white {
        rgba(180, 83, 9, 1.0)
    } else {
        rgba(253, 224, 71, 1.0)
    };
    let mute_color = rgba(255, 92, 92, 1.0);

    // Top meta row
    match snap.repeat_icon {
        Some(RepeatPhase::Work) => {
            draw_work_icon(&mut pixmap, 164.0, 11.0, 12.0, work_color, dpi);
        }
        Some(RepeatPhase::Break) => {
            draw_break_icon(&mut pixmap, 164.0, 11.0, 12.0, break_color, dpi);
        }
        None => {
            if snap.bar_direction == BarDirection::Countup {
                draw_mini_text(&mut pixmap, "UP", 191.0, 14.0, 8.0, unit_color, dpi);
            }
        }
    }

    if let Some(count) = snap.display_repeat_count {
        let rep_alpha = if snap.blink_repeat_count && !state.blink_on {
            0.2
        } else {
            0.85
        };
        let rep_color = if is_white {
            rgba(17, 24, 39, rep_alpha)
        } else {
            rgba(244, 247, 251, rep_alpha)
        };
        let label = format!("×{:02}", count.min(99));
        draw_mini_text(&mut pixmap, &label, 180.0, 13.5, 8.5, rep_color, dpi);
    }

    // Bottom meta row
    if snap.show_half_notify_icon {
        draw_mini_text(&mut pixmap, "1/2", 174.0, 29.0, 7.5, half_color, dpi);
    }
    if snap.show_mute_icon {
        draw_mute_icon(&mut pixmap, 196.0, 27.5, 11.5, mute_color, dpi);
    }

    // 5. Hover quick-action buttons (Play/Pause/Stop + Reset + Settings)
    if is_hovered {
        let fade_x = 96.0;
        let fade_w = (TIMER_WIDTH as f32) - fade_x - 1.5;
        let hover_bg_solid = if is_white {
            rgba(248, 250, 253, 0.96)
        } else {
            rgba(12, 15, 22, 0.94)
        };
        let hover_bg_clear = if is_white {
            rgba(248, 250, 253, 0.0)
        } else {
            rgba(12, 15, 22, 0.0)
        };
        if let Some(grad) = LinearGradient::new(
            Point::from_xy(fade_x, 0.0),
            Point::from_xy(fade_x + fade_w, 0.0),
            vec![
                GradientStop::new(0.0, hover_bg_clear),
                GradientStop::new(0.24, hover_bg_solid),
                GradientStop::new(1.0, hover_bg_solid),
            ],
            SpreadMode::Pad,
            Transform::identity(),
        ) {
            if let Some(fade_path) = rounded_rect_path(fade_x, 1.5, fade_w, TIMER_HEIGHT as f32 - 3.0, 11.0) {
                let mut paint = Paint::default();
                paint.shader = grad;
                paint.anti_alias = true;
                pixmap.fill_path(&fade_path, &paint, FillRule::Winding, xf, None);
            }
        }

        let neutral_fg = if is_white {
            rgba(17, 24, 39, 1.0)
        } else {
            rgba(245, 248, 252, 1.0)
        };
        let neutral_bg = if is_white {
            rgba(15, 23, 42, 0.08)
        } else {
            rgba(255, 255, 255, 0.11)
        };

        // Toggle button
        let (tx, ty, tw, th) = BTN_TOGGLE_RECT;
        let toggle_hovered = state.hover == CornerHoverTarget::ToggleBtn;
        let (toggle_bg, toggle_border, toggle_fg) = if snap.is_alarming {
            (
                rgba(220, 38, 38, if toggle_hovered { 1.0 } else { 0.90 }),
                rgba(254, 202, 202, 0.55),
                rgba(255, 255, 255, 1.0),
            )
        } else if snap.is_running {
            (
                rgba(217, 119, 6, if toggle_hovered { 1.0 } else { 0.86 }),
                rgba(253, 230, 138, 0.50),
                rgba(255, 255, 255, 1.0),
            )
        } else if toggle_hovered {
            (rgba(56, 189, 248, 0.28), border_color, neutral_fg)
        } else {
            (neutral_bg, border_color, neutral_fg)
        };

        if let Some(bp) = rounded_rect_path(tx, ty, tw, th, 8.0) {
            let mut p = Paint::default();
            p.set_color(toggle_bg);
            p.anti_alias = true;
            pixmap.fill_path(&bp, &p, FillRule::Winding, xf, None);
            p.set_color(toggle_border);
            pixmap.stroke_path(&bp, &p, &Stroke { width: 1.0, ..Stroke::default() }, xf, None);
        }

        let tcx = tx + tw * 0.5;
        let tcy = ty + th * 0.5;
        if snap.is_alarming {
            draw_stop_icon(&mut pixmap, tcx, tcy, toggle_fg, dpi);
        } else if snap.is_running {
            draw_pause_icon(&mut pixmap, tcx, tcy, toggle_fg, dpi);
        } else {
            draw_play_icon(&mut pixmap, tcx, tcy, toggle_fg, dpi);
        }

        // Reset button
        let (rx, ry, rw, rh) = BTN_RESET_RECT;
        let reset_hovered = state.hover == CornerHoverTarget::ResetBtn;
        let reset_bg = if reset_hovered {
            rgba(248, 113, 113, 0.28)
        } else {
            neutral_bg
        };
        if let Some(bp) = rounded_rect_path(rx, ry, rw, rh, 8.0) {
            let mut p = Paint::default();
            p.set_color(reset_bg);
            p.anti_alias = true;
            pixmap.fill_path(&bp, &p, FillRule::Winding, xf, None);
            p.set_color(border_color);
            pixmap.stroke_path(&bp, &p, &Stroke { width: 1.0, ..Stroke::default() }, xf, None);
        }
        draw_reset_icon(&mut pixmap, rx + rw * 0.5, ry + rh * 0.5, neutral_fg, dpi);

        // Settings button
        let (sx, sy, sw, sh) = BTN_SETTINGS_RECT;
        let settings_hovered = state.hover == CornerHoverTarget::SettingsBtn;
        let settings_bg = if settings_hovered {
            rgba(56, 189, 248, 0.28)
        } else {
            neutral_bg
        };

        if let Some(bp) = rounded_rect_path(sx, sy, sw, sh, 8.0) {
            let mut p = Paint::default();
            p.set_color(settings_bg);
            p.anti_alias = true;
            pixmap.fill_path(&bp, &p, FillRule::Winding, xf, None);
            p.set_color(border_color);
            pixmap.stroke_path(&bp, &p, &Stroke { width: 1.0, ..Stroke::default() }, xf, None);
        }
        draw_settings_icon(&mut pixmap, sx + sw * 0.5, sy + sh * 0.5, neutral_fg, dpi);
    }

    let effective_opacity = if state.is_dragging {
        1.0
    } else if is_hovered {
        state.timer_opacity.max(0.92)
    } else {
        state.timer_opacity
    };
    apply_global_opacity(&mut pixmap, effective_opacity);

    Some(pixmap)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timer_engine::TimerEngine;

    #[test]
    fn renders_bar_and_corner_pixmaps_without_panicking() {
        let mut engine = TimerEngine::new(None);
        engine.set_normal_time_directly(25 * 60);
        let snap = engine.get_snapshot();

        let bar = render_bar_pixmap(
            1920,
            32,
            &BarRenderState {
                ratio: 0.75,
                is_moving: true,
                is_alarming: false,
                alarm_pulse: 0.0,
                bar_position: BarPosition::Top,
                bar_thickness_logical: 10,
                bar_opacity: 0.9,
                dpi_scale: 1.0,
            },
        )
        .expect("bar pixmap");
        assert_eq!(bar.width(), 1920);
        assert_eq!(bar.height(), 32);
        assert!(bar.data().iter().any(|&b| b != 0));

        let corner = render_timer_pixmap(
            1.5,
            &CornerRenderState {
                snapshot: snap,
                body_color: BodyColor::Black,
                timer_opacity: 0.85,
                hover: CornerHoverTarget::ResetBtn,
                is_dragging: false,
                alarm_pulse: 0.0,
                blink_on: true,
            },
        )
        .expect("corner pixmap");
        assert_eq!(corner.width(), 330);
        assert_eq!(corner.height(), 75);
        assert!(corner.data().iter().any(|&b| b != 0));
    }

    #[test]
    fn corner_hit_test_distinguishes_buttons_and_pill() {
        assert_eq!(hit_test_corner_logical(130.0, 25.0), CornerHoverTarget::ToggleBtn);
        assert_eq!(hit_test_corner_logical(164.0, 25.0), CornerHoverTarget::ResetBtn);
        assert_eq!(hit_test_corner_logical(194.0, 25.0), CornerHoverTarget::SettingsBtn);
        assert_eq!(hit_test_corner_logical(60.0, 25.0), CornerHoverTarget::Pill);
        assert_eq!(hit_test_corner_logical(-1.0, 25.0), CornerHoverTarget::None);
    }
}
