pub mod audio;
pub mod bar_math;
pub mod config;
pub mod renderer;
pub mod timer_engine;
pub mod types;
pub mod win32_overlay;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, UserAttentionType, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

use crate::audio::SoundEngine;
use crate::config::{load_config, save_config};
use crate::timer_engine::TimerEngine;
use crate::types::{
    BarPosition, BodyColor, DesktopSettings, DesktopSettingsPatch, DialUnit, DisplayInfo,
    EngineEvent, FullAppConfig, InitialControlState, OverlaySyncPayload, Point2D, TimerMode,
    TimerSnapshot, VolumeLevel, WindowBounds, CONTROL_HEIGHT, CONTROL_WIDTH,
};
use crate::win32_overlay::{NativeOverlayHandle, OverlayCallback, OverlayStateUpdate};

const CONTROL_WINDOW_LABEL: &str = "control";
const TRAY_ID: &str = "vbt20-tray";

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn snapshot_visibly_changed(prev: &TimerSnapshot, next: &TimerSnapshot) -> bool {
    prev.state != next.state
        || prev.display_minutes != next.display_minutes
        || prev.display_seconds != next.display_seconds
        || prev.lit_bars != next.lit_bars
        || prev.display_repeat_count != next.display_repeat_count
        || prev.repeat_icon != next.repeat_icon
        || prev.blink_time != next.blink_time
        || prev.is_running != next.is_running
        || prev.is_alarming != next.is_alarming
}

fn clamp_control_position(
    saved: Option<WindowBounds>,
    displays: &[DisplayInfo],
) -> (f64, f64) {
    let primary = displays
        .iter()
        .find(|d| d.is_primary)
        .or_else(|| displays.first());

    let default_pos = if let Some(d) = primary {
        let scale = (d.scale_factor as f64 / 100.0).clamp(0.75, 4.0);
        let wa_x = d.work_x as f64 / scale;
        let wa_y = d.work_y as f64 / scale;
        let wa_w = d.work_width as f64 / scale;
        let wa_h = d.work_height as f64 / scale;
        (
            (wa_x + (wa_w - CONTROL_WIDTH as f64) / 2.0).round(),
            (wa_y + (wa_h - CONTROL_HEIGHT as f64) / 2.0).round(),
        )
    } else {
        (200.0, 160.0)
    };

    let Some(bounds) = saved else {
        return default_pos;
    };

    let intersects_any = displays.iter().any(|d| {
        let scale = (d.scale_factor as f64 / 100.0).clamp(0.75, 4.0);
        let wa_x = d.work_x as f64 / scale;
        let wa_y = d.work_y as f64 / scale;
        let wa_w = d.work_width as f64 / scale;
        let wa_h = d.work_height as f64 / scale;
        (bounds.x as f64) + (CONTROL_WIDTH as f64) > wa_x + 40.0
            && (bounds.x as f64) < wa_x + wa_w - 40.0
            && (bounds.y as f64) + (CONTROL_HEIGHT as f64) > wa_y + 40.0
            && (bounds.y as f64) < wa_y + wa_h - 40.0
    });

    if intersects_any {
        (bounds.x as f64, bounds.y as f64)
    } else {
        default_pos
    }
}

struct CoreData {
    engine: TimerEngine,
    desktop: DesktopSettings,
    displays: Vec<DisplayInfo>,
    last_snapshot: TimerSnapshot,
    control_visible: bool,
    config_dir: PathBuf,
}

struct AppController {
    core: Mutex<CoreData>,
    sound: SoundEngine,
    overlay: Mutex<Option<NativeOverlayHandle>>,
    tray: Mutex<Option<TrayIcon>>,
    ticker_signal: Arc<(Mutex<bool>, Condvar)>,
    is_quitting: AtomicBool,
}

impl AppController {
    fn new(config_dir: PathBuf, initial_config: FullAppConfig) -> Arc<Self> {
        let engine = TimerEngine::new(Some(initial_config.timer));
        let last_snapshot = engine.get_snapshot();
        let mut desktop = initial_config.desktop;
        desktop.sanitize();

        Arc::new(Self {
            core: Mutex::new(CoreData {
                engine,
                desktop,
                displays: Vec::new(),
                last_snapshot,
                control_visible: false,
                config_dir,
            }),
            sound: SoundEngine::new(),
            overlay: Mutex::new(None),
            tray: Mutex::new(None),
            ticker_signal: Arc::new((Mutex::new(false), Condvar::new())),
            is_quitting: AtomicBool::new(false),
        })
    }

    fn wake_ticker(&self, running: bool) {
        let (lock, cvar) = &*self.ticker_signal;
        if let Ok(mut flag) = lock.lock() {
            *flag = running;
            if running {
                cvar.notify_one();
            }
        }
    }

    fn persist_locked(core: &CoreData) {
        let full = FullAppConfig {
            timer: core.engine.get_persisted_state(),
            desktop: core.desktop.clone(),
        };
        save_config(&core.config_dir, &full);
    }

    fn handle_engine_events(&self, app: &AppHandle, events: &[EngineEvent], volume: VolumeLevel, os_notify: bool, flash_taskbar: bool) {
        for ev in events {
            match ev {
                EngineEvent::ButtonBeep => {
                    self.sound.play_button_beep(volume);
                }
                EngineEvent::VolumeSample { volume: sample_vol } => {
                    self.sound.play_volume_sample(*sample_vol);
                }
                EngineEvent::HalfNotify { .. } => {
                    self.sound.play_half_notify(volume);
                }
                EngineEvent::AlarmStart {
                    kind,
                    duration_ms,
                    title,
                    body,
                } => {
                    self.sound.start_alarm(*kind, *duration_ms, volume);
                    if os_notify {
                        if let Ok(ov) = self.overlay.lock() {
                            if let Some(handle) = ov.as_ref() {
                                handle.notify(title.clone(), body.clone());
                            }
                        }
                    }
                    if flash_taskbar && *kind == crate::types::AlarmKind::Complete {
                        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
                            let _ = win.request_user_attention(Some(UserAttentionType::Informational));
                        }
                    }
                }
                EngineEvent::AlarmStop => {
                    self.sound.stop_alarm();
                    if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
                        let _ = win.request_user_attention(None);
                    }
                }
            }
        }
    }

    fn sync_views(&self, app: &AppHandle, payload: &OverlaySyncPayload, control_visible: bool) {
        if let Ok(ov) = self.overlay.lock() {
            if let Some(handle) = ov.as_ref() {
                handle.sync(OverlayStateUpdate {
                    snapshot: payload.snapshot.clone(),
                    desktop: payload.desktop.clone(),
                    control_visible,
                });
            }
        }

        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
            let _ = win.emit("vbt:state-sync", payload);
        }
    }

    fn commit_mutation(
        &self,
        app: &AppHandle,
        events: Vec<EngineEvent>,
        persist: bool,
        refresh_tray: bool,
    ) -> OverlaySyncPayload {
        let (payload, volume, os_notify, flash_taskbar, is_running, control_visible) = {
            let mut core = self.core.lock().unwrap();
            let snap = core.engine.get_snapshot();
            core.last_snapshot = snap.clone();
            if persist {
                Self::persist_locked(&core);
            }
            let payload = OverlaySyncPayload {
                snapshot: snap.clone(),
                desktop: core.desktop.clone(),
                synced_at_epoch_ms: now_epoch_ms(),
            };
            (
                payload,
                core.engine.volume(),
                core.desktop.os_notification,
                core.desktop.flash_taskbar,
                snap.is_running,
                core.control_visible,
            )
        };

        self.wake_ticker(is_running);
        self.handle_engine_events(app, &events, volume, os_notify, flash_taskbar);
        self.sync_views(app, &payload, control_visible);
        if refresh_tray {
            self.rebuild_tray_menu(app);
        }
        payload
    }

    fn execute_command(self: &Arc<Self>, app: &AppHandle, command: &str) -> OverlaySyncPayload {
        let mut events = Vec::new();
        let mut should_persist = false;
        let mut refresh_tray = false;
        let mut auto_hide = false;

        match command {
            "start-stop" => {
                let mut core = self.core.lock().unwrap();
                let was_running = core.engine.is_running();
                let (changed, evs) = core.engine.press_start_stop();
                if changed {
                    events = evs;
                    should_persist = true;
                    let snap = core.engine.get_snapshot();
                    if !was_running
                        && snap.is_running
                        && !snap.is_alarming
                        && core.desktop.auto_hide_control_on_start
                    {
                        auto_hide = true;
                    }
                }
            }
            "reset" => {
                let mut core = self.core.lock().unwrap();
                let (changed, evs) = core.engine.press_reset();
                if changed {
                    events = evs;
                    should_persist = true;
                }
            }
            "preset-pomodoro" => {
                let mut core = self.core.lock().unwrap();
                let (changed, evs) = core.engine.apply_repeat_preset(25 * 60, 5 * 60, 4);
                if changed {
                    events = evs;
                    should_persist = true;
                }
            }
            "preset-60m" | "preset-25m" | "preset-15m" => {
                let mins = match command {
                    "preset-60m" => 60,
                    "preset-25m" => 25,
                    _ => 15,
                };
                let mut core = self.core.lock().unwrap();
                if core.engine.get_snapshot().mode != TimerMode::Normal {
                    let (_, evs1) = core.engine.press_mode();
                    events.extend(evs1);
                }
                let (changed, evs2) = core.engine.set_normal_time_directly(mins * 60);
                if changed {
                    events.extend(evs2);
                    should_persist = true;
                }
            }
            "toggle-always-on-top" => {
                let new_val = {
                    let mut core = self.core.lock().unwrap();
                    core.desktop.always_on_top = !core.desktop.always_on_top;
                    core.desktop.always_on_top
                };
                if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
                    let _ = win.set_always_on_top(new_val);
                }
                should_persist = true;
                refresh_tray = true;
            }
            "toggle-bar-position" => {
                {
                    let mut core = self.core.lock().unwrap();
                    core.desktop.bar_position = match core.desktop.bar_position {
                        BarPosition::Top => BarPosition::Bottom,
                        BarPosition::Bottom => BarPosition::Top,
                    };
                }
                should_persist = true;
                refresh_tray = true;
            }
            "toggle-body-color" => {
                {
                    let mut core = self.core.lock().unwrap();
                    core.desktop.body_color = match core.desktop.body_color {
                        BodyColor::Black => BodyColor::White,
                        BodyColor::White => BodyColor::Black,
                    };
                }
                should_persist = true;
            }
            "open-settings" => {
                self.open_control_window(app);
            }
            other if other.starts_with("set-bar-display:") => {
                let raw = &other["set-bar-display:".len()..];
                let next_id = if raw == "primary" || raw.is_empty() {
                    None
                } else {
                    raw.parse::<i64>().ok()
                };
                {
                    let mut core = self.core.lock().unwrap();
                    core.desktop.bar_display_id = next_id;
                }
                should_persist = true;
                refresh_tray = true;
            }
            _ => {}
        }

        let payload = self.commit_mutation(app, events, should_persist, refresh_tray);
        if auto_hide {
            self.hide_control_window(app);
        }
        payload
    }

    fn open_control_window(self: &Arc<Self>, app: &AppHandle) {
        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            return;
        }

        let (pos_x, pos_y, always_on_top) = {
            let core = self.core.lock().unwrap();
            let (x, y) = clamp_control_position(core.desktop.window_bounds, &core.displays);
            (x, y, core.desktop.always_on_top)
        };

        let builder = WebviewWindowBuilder::new(
            app,
            CONTROL_WINDOW_LABEL,
            WebviewUrl::App("index.html?view=control".into()),
        )
        .title("Visual Bar Timer Plus (VBT20)")
        .inner_size(CONTROL_WIDTH as f64, CONTROL_HEIGHT as f64)
        .position(pos_x, pos_y)
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .maximizable(false)
        .shadow(false)
        .always_on_top(always_on_top)
        .visible(true);

        if let Ok(win) = builder.build() {
            {
                let mut core = self.core.lock().unwrap();
                core.control_visible = true;
            }
            self.rebuild_tray_menu(app);
            self.sync_overlay_control_visibility(true);

            let ctrl_arc = Arc::clone(self);
            let app_clone = app.clone();
            let win_clone = win.clone();
            win.on_window_event(move |event| match event {
                WindowEvent::Moved(_) => {
                    ctrl_arc.save_control_window_bounds(&win_clone, false);
                }
                WindowEvent::CloseRequested { .. } => {
                    ctrl_arc.save_control_window_bounds(&win_clone, true);
                    // Allow WebView2 window to destroy completely so RAM is reclaimed!
                }
                WindowEvent::Destroyed => {
                    {
                        let mut core = ctrl_arc.core.lock().unwrap();
                        core.control_visible = false;
                    }
                    ctrl_arc.rebuild_tray_menu(&app_clone);
                    ctrl_arc.sync_overlay_control_visibility(false);
                }
                _ => {}
            });
        }
    }

    fn save_control_window_bounds(&self, win: &tauri::WebviewWindow, persist: bool) {
        if let (Ok(pos), Ok(scale)) = (win.outer_position(), win.scale_factor()) {
            let s = if scale > 0.0 { scale } else { 1.0 };
            let logical_x = (pos.x as f64 / s).round() as i32;
            let logical_y = (pos.y as f64 / s).round() as i32;
            let mut core = self.core.lock().unwrap();
            core.desktop.window_bounds = Some(WindowBounds {
                x: logical_x,
                y: logical_y,
                width: CONTROL_WIDTH,
                height: CONTROL_HEIGHT,
            });
            if persist {
                Self::persist_locked(&core);
            }
        }
    }

    /// Destroys the on-demand WebView2 control window completely so WebView2 memory is released.
    fn hide_control_window(&self, app: &AppHandle) {
        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
            self.save_control_window_bounds(&win, true);
            let _ = win.destroy();
        }
    }

    fn sync_overlay_control_visibility(&self, visible: bool) {
        let (snap, desktop) = {
            let core = self.core.lock().unwrap();
            (core.engine.get_snapshot(), core.desktop.clone())
        };
        if let Ok(ov) = self.overlay.lock() {
            if let Some(handle) = ov.as_ref() {
                handle.sync(OverlayStateUpdate {
                    snapshot: snap,
                    desktop,
                    control_visible: visible,
                });
            }
        }
    }

    fn quit_application(&self, app: &AppHandle) {
        self.is_quitting.store(true, Ordering::SeqCst);
        self.sound.stop_alarm();
        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
            self.save_control_window_bounds(&win, false);
        }
        if let Ok(core) = self.core.lock() {
            Self::persist_locked(&core);
        }
        if let Ok(ov) = self.overlay.lock() {
            if let Some(handle) = ov.as_ref() {
                handle.shutdown();
            }
        }
        app.exit(0);
    }

    fn build_tray_menu(&self, app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
        let (control_visible, always_on_top, bar_position, bar_display_id, displays) = {
            let core = self.core.lock().unwrap();
            (
                core.control_visible,
                core.desktop.always_on_top,
                core.desktop.bar_position,
                core.desktop.bar_display_id,
                core.displays.clone(),
            )
        };

        let menu = Menu::new(app)?;
        menu.append(&MenuItem::with_id(
            app,
            "toggle-control",
            if control_visible {
                "設定・操作画面を隠す"
            } else {
                "設定・操作画面を開く"
            },
            true,
            None::<&str>,
        )?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        menu.append(&MenuItem::with_id(
            app,
            "start-stop",
            "スタート / ストップ (Space)",
            true,
            None::<&str>,
        )?)?;
        menu.append(&MenuItem::with_id(
            app,
            "reset",
            "リセット (R)",
            true,
            None::<&str>,
        )?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        menu.append(&MenuItem::with_id(
            app,
            "preset-pomodoro",
            "プリセット: ポモドーロ (25分 / 5分 × 4回)",
            true,
            None::<&str>,
        )?)?;
        menu.append(&MenuItem::with_id(
            app,
            "preset-60m",
            "プリセット: 60分カウントダウン",
            true,
            None::<&str>,
        )?)?;
        menu.append(&MenuItem::with_id(
            app,
            "preset-15m",
            "プリセット: 15分カウントダウン",
            true,
            None::<&str>,
        )?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        menu.append(&CheckMenuItem::with_id(
            app,
            "toggle-always-on-top",
            "常に最前面に表示 (T)",
            true,
            always_on_top,
            None::<&str>,
        )?)?;
        menu.append(&MenuItem::with_id(
            app,
            "toggle-bar-position",
            if bar_position == BarPosition::Top {
                "バーを画面下部に移動"
            } else {
                "バーを画面上部に移動"
            },
            true,
            None::<&str>,
        )?)?;

        let disp_sub = Submenu::new(app, "バーの表示ディスプレイ", true)?;
        disp_sub.append(&CheckMenuItem::with_id(
            app,
            "set-bar-display:primary",
            "プライマリ (自動)",
            true,
            bar_display_id.is_none(),
            None::<&str>,
        )?)?;
        disp_sub.append(&PredefinedMenuItem::separator(app)?)?;
        for (idx, d) in displays.iter().enumerate() {
            let num = idx + 1;
            let mut meta = Vec::new();
            if d.width > 0 && d.height > 0 {
                meta.push(format!("{}×{}", d.width, d.height));
            }
            if d.is_primary {
                meta.push("メイン".to_string());
            }
            let meta_str = if meta.is_empty() {
                String::new()
            } else {
                format!(" ({})", meta.join("・"))
            };
            let label = if d.label.is_empty() {
                format!("ディスプレイ {}{}", num, meta_str)
            } else {
                format!("{}: {}{}", num, d.label, meta_str)
            };
            disp_sub.append(&CheckMenuItem::with_id(
                app,
                format!("set-bar-display:{}", d.id),
                label,
                true,
                bar_display_id == Some(d.id),
                None::<&str>,
            )?)?;
        }
        menu.append(&disp_sub)?;

        menu.append(&MenuItem::with_id(
            app,
            "reset-timer-pos",
            "時間表示を右下に戻す",
            true,
            None::<&str>,
        )?)?;
        menu.append(&MenuItem::with_id(
            app,
            "toggle-body-color",
            "本体色切替 (クロ / シロ)",
            true,
            None::<&str>,
        )?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        menu.append(&MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?)?;

        Ok(menu)
    }

    fn rebuild_tray_menu(&self, app: &AppHandle) {
        if let Ok(menu) = self.build_tray_menu(app) {
            if let Ok(tray_guard) = self.tray.lock() {
                if let Some(tray) = tray_guard.as_ref() {
                    let _ = tray.set_menu(Some(menu));
                }
            }
        }
    }
}

// ============================================================================
// Tauri Commands (invoked only while on-demand WebView2 control window is open)
// ============================================================================

#[tauri::command]
fn get_initial_state(ctrl: State<'_, Arc<AppController>>) -> InitialControlState {
    let core = ctrl.core.lock().unwrap();
    InitialControlState {
        snapshot: core.engine.get_snapshot(),
        desktop: core.desktop.clone(),
        displays: core.displays.clone(),
        synced_at_epoch_ms: now_epoch_ms(),
    }
}

#[tauri::command]
fn cmd_press_start_stop(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
) -> OverlaySyncPayload {
    ctrl.execute_command(&app, "start-stop")
}

#[tauri::command]
fn cmd_press_reset(app: AppHandle, ctrl: State<'_, Arc<AppController>>) -> OverlaySyncPayload {
    ctrl.execute_command(&app, "reset")
}

#[tauri::command]
fn cmd_press_all_reset(app: AppHandle, ctrl: State<'_, Arc<AppController>>) -> OverlaySyncPayload {
    let (changed, events) = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.press_all_reset()
    };
    ctrl.commit_mutation(&app, events, changed, false)
}

#[tauri::command]
fn cmd_press_mode(app: AppHandle, ctrl: State<'_, Arc<AppController>>) -> OverlaySyncPayload {
    let (changed, events) = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.press_mode()
    };
    ctrl.commit_mutation(&app, events, changed, false)
}

#[tauri::command]
fn cmd_press_half_notify(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
) -> OverlaySyncPayload {
    let events = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.press_half_notify()
    };
    ctrl.commit_mutation(&app, events, true, false)
}

#[tauri::command]
fn cmd_set_volume(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
    volume: VolumeLevel,
) -> OverlaySyncPayload {
    let events = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.set_volume(volume)
    };
    ctrl.commit_mutation(&app, events, true, false)
}

#[tauri::command]
fn cmd_cycle_volume(app: AppHandle, ctrl: State<'_, Arc<AppController>>) -> OverlaySyncPayload {
    let events = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.cycle_volume()
    };
    ctrl.commit_mutation(&app, events, true, false)
}

#[tauri::command]
fn cmd_set_dial_unit(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
    unit: DialUnit,
) -> OverlaySyncPayload {
    let (_changed, events) = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.set_dial_unit(unit)
    };
    ctrl.commit_mutation(&app, events, false, false)
}

#[tauri::command]
fn cmd_press_dial_push(app: AppHandle, ctrl: State<'_, Arc<AppController>>) -> OverlaySyncPayload {
    let (_changed, events) = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.press_dial_push()
    };
    ctrl.commit_mutation(&app, events, false, false)
}

#[tauri::command]
fn cmd_adjust_delta(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
    delta: i32,
) -> OverlaySyncPayload {
    let (changed, events) = {
        let mut core = ctrl.core.lock().unwrap();
        core.engine.adjust_by_delta(delta)
    };
    ctrl.commit_mutation(&app, events, changed, false)
}

#[tauri::command]
fn cmd_handle_command(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
    command: String,
) -> OverlaySyncPayload {
    ctrl.execute_command(&app, &command)
}

#[tauri::command]
fn cmd_update_desktop_settings(
    app: AppHandle,
    ctrl: State<'_, Arc<AppController>>,
    patch: DesktopSettingsPatch,
) -> OverlaySyncPayload {
    let mut refresh_tray = false;
    let mut ontop_changed: Option<bool> = None;

    {
        let mut core = ctrl.core.lock().unwrap();
        if let Some(c) = patch.body_color {
            core.desktop.body_color = c;
        }
        if let Some(v) = patch.always_on_top {
            if core.desktop.always_on_top != v {
                core.desktop.always_on_top = v;
                ontop_changed = Some(v);
                refresh_tray = true;
            }
        }
        if let Some(v) = patch.auto_hide_control_on_start {
            core.desktop.auto_hide_control_on_start = v;
        }
        if let Some(pos) = patch.bar_position {
            if core.desktop.bar_position != pos {
                core.desktop.bar_position = pos;
                refresh_tray = true;
            }
        }
        if let Some(disp_id) = patch.bar_display_id {
            if core.desktop.bar_display_id != disp_id {
                core.desktop.bar_display_id = disp_id;
                refresh_tray = true;
            }
        }
        if let Some(th) = patch.bar_thickness {
            core.desktop.bar_thickness = th;
        }
        if let Some(op) = patch.bar_opacity {
            core.desktop.bar_opacity = op;
        }
        if let Some(op) = patch.timer_opacity {
            core.desktop.timer_opacity = op;
        }
        if let Some(v) = patch.os_notification {
            core.desktop.os_notification = v;
        }
        if let Some(v) = patch.flash_taskbar {
            core.desktop.flash_taskbar = v;
        }
        core.desktop.sanitize();
    }

    if let Some(flag) = ontop_changed {
        if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
            let _ = win.set_always_on_top(flag);
        }
    }

    ctrl.commit_mutation(&app, Vec::new(), true, refresh_tray)
}

#[tauri::command]
fn cmd_reset_timer_position(ctrl: State<'_, Arc<AppController>>) {
    {
        let mut core = ctrl.core.lock().unwrap();
        core.desktop.timer_position = None;
        AppController::persist_locked(&core);
    }
    if let Ok(ov) = ctrl.overlay.lock() {
        if let Some(handle) = ov.as_ref() {
            handle.reset_timer_position();
        }
    }
}

#[tauri::command]
fn cmd_hide_control_window(app: AppHandle, ctrl: State<'_, Arc<AppController>>) {
    ctrl.hide_control_window(&app);
}

#[tauri::command]
fn cmd_close_app(app: AppHandle, ctrl: State<'_, Arc<AppController>>) {
    ctrl.quit_application(&app);
}

#[tauri::command]
fn cmd_show_context_menu(ctrl: State<'_, Arc<AppController>>) {
    if let Ok(ov) = ctrl.overlay.lock() {
        if let Some(handle) = ov.as_ref() {
            handle.show_context_menu();
        }
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(ctrl) = app.try_state::<Arc<AppController>>() {
                ctrl.open_control_window(app);
            }
        }))
        .setup(|app| {
            let app_handle = app.handle().clone();
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let initial_cfg = load_config(&config_dir);
            let controller = AppController::new(config_dir, initial_cfg);
            app.manage(Arc::clone(&controller));

            // 1. Start native Win32 Bar + Corner Timer overlay windows immediately
            let initial_overlay = {
                let core = controller.core.lock().unwrap();
                OverlayStateUpdate {
                    snapshot: core.last_snapshot.clone(),
                    desktop: core.desktop.clone(),
                    control_visible: true,
                }
            };

            let cb_ctrl = Arc::clone(&controller);
            let cb_app = app_handle.clone();
            let (overlay_handle, displays) =
                NativeOverlayHandle::start(initial_overlay, move |event| match event {
                    OverlayCallback::Command(cmd) => {
                        cb_ctrl.execute_command(&cb_app, &cmd);
                    }
                    OverlayCallback::OpenSettings => {
                        cb_ctrl.open_control_window(&cb_app);
                    }
                    OverlayCallback::HideSettings => {
                        cb_ctrl.hide_control_window(&cb_app);
                    }
                    OverlayCallback::ResetTimerPosition => {
                        {
                            let mut core = cb_ctrl.core.lock().unwrap();
                            core.desktop.timer_position = None;
                            AppController::persist_locked(&core);
                        }
                        if let Ok(ov) = cb_ctrl.overlay.lock() {
                            if let Some(h) = ov.as_ref() {
                                h.reset_timer_position();
                            }
                        }
                    }
                    OverlayCallback::QuitApp => {
                        cb_ctrl.quit_application(&cb_app);
                    }
                    OverlayCallback::TimerPositionSaved(pos) => {
                        let mut core = cb_ctrl.core.lock().unwrap();
                        core.desktop.timer_position = Some(Point2D { x: pos.x, y: pos.y });
                        AppController::persist_locked(&core);
                    }
                    OverlayCallback::DisplaysChanged(new_displays) => {
                        {
                            let mut core = cb_ctrl.core.lock().unwrap();
                            core.displays = new_displays.clone();
                        }
                        cb_ctrl.rebuild_tray_menu(&cb_app);
                        if let Some(win) = cb_app.get_webview_window(CONTROL_WINDOW_LABEL) {
                            let _ = win.emit("vbt:displays-changed", &new_displays);
                        }
                    }
                });

            {
                let mut core = controller.core.lock().unwrap();
                core.displays = displays;
            }
            {
                let mut ov = controller.overlay.lock().unwrap();
                *ov = Some(overlay_handle);
            }

            // 2. Build System Tray icon & menu
            let menu = controller.build_tray_menu(&app_handle)?;
            let tray_ctrl = Arc::clone(&controller);
            let tray_ctrl_click = Arc::clone(&controller);
            let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .tooltip("Visual Bar Timer Plus (VBT20)")
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "toggle-control" => {
                            let is_open = app.get_webview_window(CONTROL_WINDOW_LABEL).is_some();
                            if is_open {
                                tray_ctrl.hide_control_window(app);
                            } else {
                                tray_ctrl.open_control_window(app);
                            }
                        }
                        "reset-timer-pos" => {
                            {
                                let mut core = tray_ctrl.core.lock().unwrap();
                                core.desktop.timer_position = None;
                                AppController::persist_locked(&core);
                            }
                            if let Ok(ov) = tray_ctrl.overlay.lock() {
                                if let Some(h) = ov.as_ref() {
                                    h.reset_timer_position();
                                }
                            }
                        }
                        "quit" => {
                            tray_ctrl.quit_application(app);
                        }
                        cmd => {
                            tray_ctrl.execute_command(app, cmd);
                        }
                    }
                })
                .on_tray_icon_event(move |tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        tray_ctrl_click.open_control_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            let tray = tray_builder.build(app)?;
            {
                let mut t = controller.tray.lock().unwrap();
                *t = Some(tray);
            }

            // 3. Spawn zero-idle-CPU ticker thread (sleeps on Condvar when stopped/paused)
            let tick_ctrl = Arc::clone(&controller);
            let tick_app = app_handle.clone();
            let _ = thread::Builder::new()
                .name("vbt-ticker".into())
                .spawn(move || loop {
                    if tick_ctrl.is_quitting.load(Ordering::SeqCst) {
                        break;
                    }

                    // Park completely on Condvar while timer is idle/paused
                    {
                        let (lock, cvar) = &*tick_ctrl.ticker_signal;
                        let mut running = lock.lock().unwrap();
                        while !*running {
                            if tick_ctrl.is_quitting.load(Ordering::SeqCst) {
                                return;
                            }
                            running = cvar.wait(running).unwrap();
                        }
                    }

                    thread::sleep(Duration::from_millis(100));
                    if tick_ctrl.is_quitting.load(Ordering::SeqCst) {
                        break;
                    }

                    let tick_result = {
                        let mut core = tick_ctrl.core.lock().unwrap();
                        let events = core.engine.tick();
                        let next = core.engine.get_snapshot();
                        let changed = snapshot_visibly_changed(&core.last_snapshot, &next);
                        let is_running = next.is_running;
                        if changed {
                            core.last_snapshot = next.clone();
                        }
                        let payload = if changed {
                            Some(OverlaySyncPayload {
                                snapshot: next,
                                desktop: core.desktop.clone(),
                                synced_at_epoch_ms: now_epoch_ms(),
                            })
                        } else {
                            None
                        };
                        (
                            events,
                            payload,
                            core.engine.volume(),
                            core.desktop.os_notification,
                            core.desktop.flash_taskbar,
                            is_running,
                            core.control_visible,
                        )
                    };

                    let (events, payload, volume, os_notify, flash_taskbar, is_running, control_visible) =
                        tick_result;

                    if !is_running {
                        tick_ctrl.wake_ticker(false);
                    }
                    if !events.is_empty() {
                        tick_ctrl.handle_engine_events(
                            &tick_app,
                            &events,
                            volume,
                            os_notify,
                            flash_taskbar,
                        );
                    }
                    if let Some(p) = payload {
                        tick_ctrl.sync_views(&tick_app, &p, control_visible);
                    }
                });

            // 4. Open on-demand WebView2 control window on initial launch
            controller.open_control_window(&app_handle);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            cmd_press_start_stop,
            cmd_press_reset,
            cmd_press_all_reset,
            cmd_press_mode,
            cmd_press_half_notify,
            cmd_set_volume,
            cmd_cycle_volume,
            cmd_set_dial_unit,
            cmd_press_dial_push,
            cmd_adjust_delta,
            cmd_handle_command,
            cmd_update_desktop_settings,
            cmd_reset_timer_position,
            cmd_hide_control_window,
            cmd_close_app,
            cmd_show_context_menu,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Visual Bar Timer Plus");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if let Some(ctrl) = app_handle.try_state::<Arc<AppController>>() {
                if !ctrl.is_quitting.load(Ordering::SeqCst) {
                    // Keep Rust backend + tray + native Win32 overlays alive when WebView2 control window is destroyed
                    api.prevent_exit();
                }
            }
        }
    });
}
