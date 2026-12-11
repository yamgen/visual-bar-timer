use crate::types::{
    DesktopSettings, DisplayInfo, Point2D, TimerSnapshot, TIMER_HEIGHT, TIMER_WIDTH,
};

#[derive(Debug, Clone)]
pub enum OverlayCallback {
    Command(String),
    OpenSettings,
    HideSettings,
    ResetTimerPosition,
    QuitApp,
    TimerPositionSaved(Point2D),
    DisplaysChanged(Vec<DisplayInfo>),
}

#[derive(Debug, Clone)]
pub struct OverlayStateUpdate {
    pub snapshot: TimerSnapshot,
    pub desktop: DesktopSettings,
    pub control_visible: bool,
}

/// Scales the cursor-to-window grab offset proportionally when DPI changes mid-drag,
/// keeping the grabbed point under the cursor and preventing monitor-edge ping-pong.
#[cfg(any(windows, test))]
fn scale_drag_offset_on_dpi_change(
    offset_x: i32,
    offset_y: i32,
    old_scale: f32,
    new_scale: f32,
) -> (i32, i32) {
    let safe_old = old_scale.clamp(0.75, 4.0);
    let safe_new = new_scale.clamp(0.75, 4.0);
    let ratio = safe_new / safe_old;
    let new_w = ((TIMER_WIDTH as f32) * safe_new).round() as i32;
    let new_h = ((TIMER_HEIGHT as f32) * safe_new).round() as i32;
    let max_x = (new_w - 1).max(0);
    let max_y = (new_h - 1).max(0);
    let next_ox = ((offset_x as f32) * ratio).round() as i32;
    let next_oy = ((offset_y as f32) * ratio).round() as i32;
    (next_ox.clamp(0, max_x), next_oy.clamp(0, max_y))
}

#[cfg(windows)]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ffi::OsStr;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Instant;

    use windows_sys::Win32::Foundation::{
        COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayDevicesW,
        EnumDisplayMonitors, GetDC, GetMonitorInfoW, ReleaseDC, SelectObject, AC_SRC_ALPHA,
        AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, DIB_RGB_COLORS,
        DISPLAY_DEVICEW, HDC, HMONITOR, MONITORINFOEXW, RGBQUAD,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
    };
    use windows_sys::Win32::UI::Shell::{
        Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_TIP, NIIF_NOSOUND, NIM_ADD, NIM_DELETE,
        NIM_MODIFY, NOTIFYICONDATAW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow,
        DispatchMessageW, GetCursorPos, GetMessageW, GetWindowRect, KillTimer, LoadCursorW,
        LoadIconW, PostMessageW, PostQuitMessage, RegisterClassExW, SetCursor,
        SetForegroundWindow, SetTimer, SetWindowPos, ShowWindow, TrackPopupMenuEx,
        TranslateMessage, UpdateLayeredWindow, CS_DBLCLKS, HWND_NOTOPMOST, HWND_TOPMOST,
        IDC_ARROW, IDC_HAND, IDC_SIZEALL, IDI_APPLICATION, MF_CHECKED, MF_POPUP, MF_SEPARATOR,
        MF_STRING, MSG, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW,
        SW_SHOWNOACTIVATE, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON, ULW_ALPHA, WM_APP,
        WM_DISPLAYCHANGE, WM_DPICHANGED, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP,
        WM_MOUSEMOVE, WM_RBUTTONUP, WM_SETCURSOR, WM_SETTINGCHANGE, WM_TIMER, WNDCLASSEXW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        WS_POPUP,
    };

    const WM_CAPTURECHANGED: u32 = 0x0215;
    const WM_MOUSELEAVE: u32 = 0x02A3;

    use super::{scale_drag_offset_on_dpi_change, OverlayCallback, OverlayStateUpdate};
    use crate::bar_math::should_update_bar_render;
    use crate::renderer::{
        hit_test_corner_logical, render_bar_pixmap, render_timer_pixmap, swizzle_rgba_to_bgra,
        BarRenderState, CornerHoverTarget, CornerRenderState,
    };
    use crate::types::{
        BarPosition, DesktopSettings, DisplayInfo, Point2D, TimerSnapshot, BAR_MAX_THICKNESS,
        TIMER_HEIGHT, TIMER_MARGIN_BOTTOM, TIMER_MARGIN_RIGHT, TIMER_WIDTH,
    };

    const WM_APP_WAKE: u32 = WM_APP + 1;
    const ANIM_TIMER_ID: usize = 101;
    const NOTIFY_ICON_ID: u32 = 9001;
    const NOTIFY_CLEANUP_TIMER_ID: usize = 102;
    const TOPMOST_REASSERT_TIMER_ID: usize = 103;

    const MENU_TOGGLE_CONTROL: u32 = 1001;
    const MENU_START_STOP: u32 = 1002;
    const MENU_RESET: u32 = 1003;
    const MENU_PRESET_POMODORO: u32 = 1004;
    const MENU_PRESET_60M: u32 = 1005;
    const MENU_PRESET_15M: u32 = 1006;
    const MENU_TOGGLE_ONTOP: u32 = 1007;
    const MENU_TOGGLE_BAR_POS: u32 = 1008;
    const MENU_RESET_TIMER_POS: u32 = 1009;
    const MENU_TOGGLE_COLOR: u32 = 1010;
    const MENU_QUIT: u32 = 1011;
    const MENU_DISPLAY_PRIMARY: u32 = 2000;
    const MENU_DISPLAY_BASE: u32 = 2001;

    enum OverlayCmd {
        Sync(OverlayStateUpdate),
        ResetTimerPos,
        Notify { title: String, body: String },
        ShowContextMenu,
        Shutdown,
    }

    pub struct NativeOverlayHandle {
        tx: mpsc::Sender<OverlayCmd>,
        bar_hwnd_raw: usize,
    }

    impl NativeOverlayHandle {
        pub fn start(
            initial: OverlayStateUpdate,
            on_event: impl Fn(OverlayCallback) + Send + 'static,
        ) -> (Self, Vec<DisplayInfo>) {
            let (cmd_tx, cmd_rx) = mpsc::channel::<OverlayCmd>();
            let (ready_tx, ready_rx) = mpsc::channel::<(usize, Vec<DisplayInfo>)>();

            let _ = thread::Builder::new()
                .name("vbt-win32-overlay".into())
                .spawn(move || {
                    run_overlay_thread(initial, cmd_rx, ready_tx, Arc::new(on_event));
                });

            let (bar_hwnd_raw, displays) = ready_rx.recv().unwrap_or((0, Vec::new()));
            (
                Self {
                    tx: cmd_tx,
                    bar_hwnd_raw,
                },
                displays,
            )
        }

        fn wake(&self) {
            if self.bar_hwnd_raw != 0 {
                unsafe {
                    PostMessageW(self.bar_hwnd_raw as HWND, WM_APP_WAKE, 0, 0);
                }
            }
        }

        pub fn sync(&self, update: OverlayStateUpdate) {
            let _ = self.tx.send(OverlayCmd::Sync(update));
            self.wake();
        }

        pub fn reset_timer_position(&self) {
            let _ = self.tx.send(OverlayCmd::ResetTimerPos);
            self.wake();
        }

        pub fn notify(&self, title: String, body: String) {
            let _ = self.tx.send(OverlayCmd::Notify { title, body });
            self.wake();
        }

        pub fn show_context_menu(&self) {
            let _ = self.tx.send(OverlayCmd::ShowContextMenu);
            self.wake();
        }

        pub fn shutdown(&self) {
            let _ = self.tx.send(OverlayCmd::Shutdown);
            self.wake();
        }
    }

    struct DragState {
        start_cursor: POINT,
        offset_x: i32,
        offset_y: i32,
        dragging: bool,
        pressed_target: CornerHoverTarget,
    }

    struct LayeredDraw {
        hwnd: HWND,
        x: i32,
        y: i32,
        pixmap: tiny_skia::Pixmap,
    }

    struct ContextMenuSnapshot {
        timer_hwnd: HWND,
        control_visible: bool,
        always_on_top: bool,
        bar_position: BarPosition,
        bar_display_id: Option<i64>,
        displays: Vec<DisplayInfo>,
        on_event: Arc<dyn Fn(OverlayCallback)>,
    }

    /// Side effects collected while `STATE` is borrowed and executed strictly *after*
    /// the `RefCell` guard is dropped, preventing re-entrant Win32 messages (e.g.,
    /// `WM_DPICHANGED` sent synchronously during `SetWindowPos`/`UpdateLayeredWindow`
    /// or messages pumped by `TrackPopupMenuEx`) from triggering a `BorrowMutError` panic.
    enum Win32Action {
        LayeredDraw(LayeredDraw),
        MoveWindow {
            hwnd: HWND,
            x: i32,
            y: i32,
        },
        ApplyZOrder {
            bar_hwnd: HWND,
            timer_hwnd: HWND,
            always_on_top: bool,
        },
        SetTimer {
            hwnd: HWND,
            id: usize,
            elapse_ms: u32,
        },
        KillTimer {
            hwnd: HWND,
            id: usize,
        },
        TrackMouseLeave {
            hwnd: HWND,
        },
        SetCapture {
            hwnd: HWND,
        },
        ReleaseCapture,
        ShowBalloon {
            bar_hwnd: HWND,
            title: String,
            body: String,
            already_added: bool,
        },
        CleanupNotifyIcon {
            bar_hwnd: HWND,
        },
        ShowContextMenu(ContextMenuSnapshot),
        Shutdown {
            bar_hwnd: HWND,
            timer_hwnd: HWND,
            cleanup_notify: bool,
        },
        Callback {
            on_event: Arc<dyn Fn(OverlayCallback)>,
            event: OverlayCallback,
        },
    }

    struct OverlayThreadState {
        bar_hwnd: HWND,
        timer_hwnd: HWND,
        cmd_rx: mpsc::Receiver<OverlayCmd>,
        on_event: Arc<dyn Fn(OverlayCallback)>,

        displays: Vec<DisplayInfo>,
        snapshot: TimerSnapshot,
        desktop: DesktopSettings,
        control_visible: bool,

        bar_width_px: u32,
        bar_height_px: u32,
        bar_dpi_scale: f32,
        last_bar_px: Option<f64>,
        last_bar_key: Option<(BarPosition, u32, i32, bool, bool)>,

        timer_dpi_scale: f32,
        timer_pos: Point2D,
        hover: CornerHoverTarget,
        tracking_mouse: bool,
        drag: Option<DragState>,

        anim_active: bool,
        anim_started: Instant,
        notify_icon_added: bool,
    }

    thread_local! {
        static STATE: RefCell<Option<OverlayThreadState>> = const { RefCell::new(None) };
        static IN_DPI_CHANGE: Cell<bool> = const { Cell::new(false) };
    }

    struct DpiChangeGuard;

    impl DpiChangeGuard {
        fn enter() -> Option<Self> {
            IN_DPI_CHANGE.with(|flag| {
                if flag.get() {
                    None
                } else {
                    flag.set(true);
                    Some(Self)
                }
            })
        }
    }

    impl Drop for DpiChangeGuard {
        fn drop(&mut self) {
            IN_DPI_CHANGE.with(|flag| flag.set(false));
        }
    }

    fn with_state<R>(f: impl FnOnce(&OverlayThreadState) -> R) -> Option<R> {
        STATE.with(|cell| {
            let Ok(guard) = cell.try_borrow() else {
                return None;
            };
            guard.as_ref().map(f)
        })
    }

    fn with_state_mut<R>(f: impl FnOnce(&mut OverlayThreadState) -> R) -> Option<R> {
        STATE.with(|cell| {
            let Ok(mut guard) = cell.try_borrow_mut() else {
                return None;
            };
            guard.as_mut().map(f)
        })
    }

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn fnv1a_positive_i64(s: &str) -> i64 {
        let mut h: u32 = 2166136261;
        for b in s.as_bytes() {
            h ^= *b as u32;
            h = h.wrapping_mul(16777619);
        }
        (h & 0x7fff_ffff) as i64
    }

    unsafe extern "system" fn enum_monitor_proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> i32 {
        let list = &mut *(lparam as *mut Vec<DisplayInfo>);
        let mut info: MONITORINFOEXW = zeroed();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _ as *mut _) == 0 {
            return 1;
        }

        let dev_len = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let dev_name = String::from_utf16_lossy(&info.szDevice[..dev_len]);

        // Try fetching friendly monitor name
        let mut label = String::new();
        let mut dd: DISPLAY_DEVICEW = zeroed();
        dd.cb = size_of::<DISPLAY_DEVICEW>() as u32;
        if EnumDisplayDevicesW(info.szDevice.as_ptr(), 0, &mut dd, 0) != 0 {
            let slen = dd
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dd.DeviceString.len());
            let raw = String::from_utf16_lossy(&dd.DeviceString[..slen]).trim().to_string();
            if !raw.is_empty()
                && !raw.eq_ignore_ascii_case("Generic PnP Monitor")
                && !raw.contains("汎用 PnP モニター")
            {
                label = raw;
            }
        }

        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let _ = GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
        let scale_factor = ((dpi_x as f32 / 96.0) * 100.0).round().clamp(75.0, 400.0) as u32;

        let rc = info.monitorInfo.rcMonitor;
        let wa = info.monitorInfo.rcWork;
        let is_primary = (info.monitorInfo.dwFlags & 1) != 0; // MONITORINFOF_PRIMARY

        list.push(DisplayInfo {
            id: fnv1a_positive_i64(&dev_name),
            label,
            is_primary,
            width: rc.right - rc.left,
            height: rc.bottom - rc.top,
            x: rc.left,
            y: rc.top,
            work_x: wa.left,
            work_y: wa.top,
            work_width: wa.right - wa.left,
            work_height: wa.bottom - wa.top,
            scale_factor,
        });

        1
    }

    pub fn enumerate_displays() -> Vec<DisplayInfo> {
        let mut list: Vec<DisplayInfo> = Vec::new();
        unsafe {
            EnumDisplayMonitors(
                null_mut(),
                null(),
                Some(enum_monitor_proc),
                &mut list as *mut Vec<DisplayInfo> as LPARAM,
            );
        }
        list.sort_by(|a, b| {
            b.is_primary
                .cmp(&a.is_primary)
                .then_with(|| a.x.cmp(&b.x))
                .then_with(|| a.y.cmp(&b.y))
                .then_with(|| a.id.cmp(&b.id))
        });
        list
    }

    fn resolve_bar_display<'a>(
        displays: &'a [DisplayInfo],
        preferred: Option<i64>,
    ) -> Option<&'a DisplayInfo> {
        if let Some(id) = preferred {
            if let Some(m) = displays.iter().find(|d| d.id == id) {
                return Some(m);
            }
        }
        displays.iter().find(|d| d.is_primary).or_else(|| displays.first())
    }

    fn primary_display(displays: &[DisplayInfo]) -> Option<&DisplayInfo> {
        displays.iter().find(|d| d.is_primary).or_else(|| displays.first())
    }

    fn default_timer_pos(displays: &[DisplayInfo]) -> (Point2D, f32) {
        if let Some(d) = primary_display(displays) {
            let scale = (d.scale_factor as f32 / 100.0).clamp(0.75, 4.0);
            let pw = ((TIMER_WIDTH as f32) * scale).round() as i32;
            let ph = ((TIMER_HEIGHT as f32) * scale).round() as i32;
            let mr = ((TIMER_MARGIN_RIGHT as f32) * scale).round() as i32;
            let mb = ((TIMER_MARGIN_BOTTOM as f32) * scale).round() as i32;
            (
                Point2D {
                    x: d.work_x + d.work_width - pw - mr,
                    y: d.work_y + d.work_height - ph - mb,
                },
                scale,
            )
        } else {
            (Point2D { x: 100, y: 100 }, 1.0)
        }
    }

    fn resolve_timer_pos(displays: &[DisplayInfo], saved: Option<Point2D>) -> (Point2D, f32) {
        let fallback = default_timer_pos(displays);
        let Some(pos) = saved else {
            return fallback;
        };

        for d in displays {
            let scale = (d.scale_factor as f32 / 100.0).clamp(0.75, 4.0);
            let pw = ((TIMER_WIDTH as f32) * scale).round() as i32;
            let ph = ((TIMER_HEIGHT as f32) * scale).round() as i32;
            if pos.x + pw > d.x + 24
                && pos.x < d.x + d.width - 24
                && pos.y + ph > d.y + 16
                && pos.y < d.y + d.height - 16
            {
                return (pos, scale);
            }
        }

        fallback
    }

    unsafe fn update_layered_from_pixmap(
        hwnd: HWND,
        x: i32,
        y: i32,
        pixmap: &tiny_skia::Pixmap,
    ) {
        let w = pixmap.width() as i32;
        let h = pixmap.height() as i32;
        if w <= 0 || h <= 0 {
            return;
        }

        let screen_dc = GetDC(null_mut());
        if screen_dc.is_null() {
            return;
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(null_mut(), screen_dc);
            return;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD {
                rgbBlue: 0,
                rgbGreen: 0,
                rgbRed: 0,
                rgbReserved: 0,
            }],
        };

        let mut bits_ptr: *mut core::ffi::c_void = null_mut();
        let hbitmap = CreateDIBSection(
            mem_dc,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            null_mut(),
            0,
        );

        if !hbitmap.is_null() && !bits_ptr.is_null() {
            let byte_len = (w as usize) * (h as usize) * 4;
            let dst = std::slice::from_raw_parts_mut(bits_ptr as *mut u8, byte_len);
            swizzle_rgba_to_bgra(pixmap.data(), dst);

            let old_obj = SelectObject(mem_dc, hbitmap as _);
            let dst_pos = POINT { x, y };
            let size = SIZE { cx: w, cy: h };
            let src_pos = POINT { x: 0, y: 0 };
            let blend = BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: 255,
                AlphaFormat: AC_SRC_ALPHA as u8,
            };

            UpdateLayeredWindow(
                hwnd,
                screen_dc,
                &dst_pos,
                &size,
                mem_dc,
                &src_pos,
                0 as COLORREF,
                &blend,
                ULW_ALPHA,
            );

            SelectObject(mem_dc, old_obj);
            DeleteObject(hbitmap as _);
        }

        DeleteDC(mem_dc);
        ReleaseDC(null_mut(), screen_dc);
    }

    unsafe fn apply_z_order_raw(bar_hwnd: HWND, timer_hwnd: HWND, always_on_top: bool) {
        let insert_after = if always_on_top {
            HWND_TOPMOST
        } else {
            HWND_NOTOPMOST
        };
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        SetWindowPos(bar_hwnd, insert_after, 0, 0, 0, 0, flags);
        SetWindowPos(timer_hwnd, insert_after, 0, 0, 0, 0, flags);
    }

    unsafe fn show_balloon_notification_raw(
        bar_hwnd: HWND,
        title: &str,
        body: &str,
        already_added: bool,
    ) {
        let mut nid: NOTIFYICONDATAW = zeroed();
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = bar_hwnd;
        nid.uID = NOTIFY_ICON_ID;
        nid.uFlags = NIF_INFO | NIF_ICON | NIF_TIP;
        nid.dwInfoFlags = NIIF_NOSOUND;
        nid.hIcon = LoadIconW(null_mut(), IDI_APPLICATION);

        let tip_w = to_wide("Visual Bar Timer Plus");
        for (dst, &src) in nid.szTip.iter_mut().zip(tip_w.iter()) {
            *dst = src;
        }
        let title_w = to_wide(title);
        for (dst, &src) in nid.szInfoTitle.iter_mut().zip(title_w.iter()) {
            *dst = src;
        }
        let body_w = to_wide(body);
        for (dst, &src) in nid.szInfo.iter_mut().zip(body_w.iter()) {
            *dst = src;
        }

        if already_added {
            Shell_NotifyIconW(NIM_MODIFY, &nid);
        } else {
            Shell_NotifyIconW(NIM_ADD, &nid);
        }
        SetTimer(bar_hwnd, NOTIFY_CLEANUP_TIMER_ID, 6000, None);
    }

    unsafe fn cleanup_notify_icon_raw(bar_hwnd: HWND) {
        KillTimer(bar_hwnd, NOTIFY_CLEANUP_TIMER_ID);
        let mut nid: NOTIFYICONDATAW = zeroed();
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = bar_hwnd;
        nid.uID = NOTIFY_ICON_ID;
        Shell_NotifyIconW(NIM_DELETE, &nid);
    }

    unsafe fn show_native_context_menu_raw(snap: &ContextMenuSnapshot) {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return;
        }

        let add_item = |m, id: u32, text: &str, checked: bool| {
            let w = to_wide(text);
            let flags = MF_STRING | if checked { MF_CHECKED } else { 0 };
            AppendMenuW(m, flags, id as usize, w.as_ptr());
        };
        let add_sep = |m| {
            AppendMenuW(m, MF_SEPARATOR, 0, null());
        };

        add_item(
            menu,
            MENU_TOGGLE_CONTROL,
            if snap.control_visible {
                "設定・操作画面を隠す"
            } else {
                "設定・操作画面を開く"
            },
            false,
        );
        add_sep(menu);
        add_item(menu, MENU_START_STOP, "スタート / ストップ (Space)", false);
        add_item(menu, MENU_RESET, "リセット (R)", false);
        add_sep(menu);
        add_item(
            menu,
            MENU_PRESET_POMODORO,
            "プリセット: ポモドーロ (25分 / 5分 × 4回)",
            false,
        );
        add_item(menu, MENU_PRESET_60M, "プリセット: 60分カウントダウン", false);
        add_item(menu, MENU_PRESET_15M, "プリセット: 15分カウントダウン", false);
        add_sep(menu);
        add_item(menu, MENU_TOGGLE_ONTOP, "常に最前面に表示 (T)", snap.always_on_top);
        add_item(
            menu,
            MENU_TOGGLE_BAR_POS,
            if snap.bar_position == BarPosition::Top {
                "バーを画面下部に移動"
            } else {
                "バーを画面上部に移動"
            },
            false,
        );

        // Display submenu
        let disp_menu = CreatePopupMenu();
        if !disp_menu.is_null() {
            add_item(
                disp_menu,
                MENU_DISPLAY_PRIMARY,
                "プライマリ (自動)",
                snap.bar_display_id.is_none(),
            );
            add_sep(disp_menu);
            for (idx, d) in snap.displays.iter().enumerate() {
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
                add_item(
                    disp_menu,
                    MENU_DISPLAY_BASE + idx as u32,
                    &label,
                    snap.bar_display_id == Some(d.id),
                );
            }
            let sub_w = to_wide("バーの表示ディスプレイ");
            AppendMenuW(menu, MF_POPUP, disp_menu as usize, sub_w.as_ptr());
        }

        add_item(menu, MENU_RESET_TIMER_POS, "時間表示を右下に戻す", false);
        add_item(menu, MENU_TOGGLE_COLOR, "本体色切替 (クロ / シロ)", false);
        add_sep(menu);
        add_item(menu, MENU_QUIT, "終了", false);

        let mut pt: POINT = zeroed();
        GetCursorPos(&mut pt);
        SetForegroundWindow(snap.timer_hwnd);
        let cmd = TrackPopupMenuEx(
            menu,
            TPM_LEFTALIGN | TPM_RIGHTBUTTON | TPM_RETURNCMD,
            pt.x,
            pt.y,
            snap.timer_hwnd,
            null(),
        ) as u32;
        DestroyMenu(menu);

        match cmd {
            MENU_TOGGLE_CONTROL => {
                if snap.control_visible {
                    (snap.on_event)(OverlayCallback::HideSettings);
                } else {
                    (snap.on_event)(OverlayCallback::OpenSettings);
                }
            }
            MENU_START_STOP => (snap.on_event)(OverlayCallback::Command("start-stop".into())),
            MENU_RESET => (snap.on_event)(OverlayCallback::Command("reset".into())),
            MENU_PRESET_POMODORO => {
                (snap.on_event)(OverlayCallback::Command("preset-pomodoro".into()))
            }
            MENU_PRESET_60M => (snap.on_event)(OverlayCallback::Command("preset-60m".into())),
            MENU_PRESET_15M => (snap.on_event)(OverlayCallback::Command("preset-15m".into())),
            MENU_TOGGLE_ONTOP => {
                (snap.on_event)(OverlayCallback::Command("toggle-always-on-top".into()))
            }
            MENU_TOGGLE_BAR_POS => {
                (snap.on_event)(OverlayCallback::Command("toggle-bar-position".into()))
            }
            MENU_RESET_TIMER_POS => (snap.on_event)(OverlayCallback::ResetTimerPosition),
            MENU_TOGGLE_COLOR => {
                (snap.on_event)(OverlayCallback::Command("toggle-body-color".into()))
            }
            MENU_QUIT => (snap.on_event)(OverlayCallback::QuitApp),
            MENU_DISPLAY_PRIMARY => {
                (snap.on_event)(OverlayCallback::Command("set-bar-display:primary".into()));
            }
            id if id >= MENU_DISPLAY_BASE => {
                let idx = (id - MENU_DISPLAY_BASE) as usize;
                if let Some(d) = snap.displays.get(idx) {
                    (snap.on_event)(OverlayCallback::Command(format!(
                        "set-bar-display:{}",
                        d.id
                    )));
                }
            }
            _ => {}
        }
    }

    unsafe fn execute_actions(actions: Vec<Win32Action>) {
        for action in actions {
            match action {
                Win32Action::LayeredDraw(draw) => {
                    update_layered_from_pixmap(draw.hwnd, draw.x, draw.y, &draw.pixmap);
                }
                Win32Action::MoveWindow { hwnd, x, y } => {
                    SetWindowPos(
                        hwnd,
                        null_mut(),
                        x,
                        y,
                        0,
                        0,
                        SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
                    );
                }
                Win32Action::ApplyZOrder {
                    bar_hwnd,
                    timer_hwnd,
                    always_on_top,
                } => {
                    apply_z_order_raw(bar_hwnd, timer_hwnd, always_on_top);
                }
                Win32Action::SetTimer {
                    hwnd,
                    id,
                    elapse_ms,
                } => {
                    SetTimer(hwnd, id, elapse_ms, None);
                }
                Win32Action::KillTimer { hwnd, id } => {
                    KillTimer(hwnd, id);
                }
                Win32Action::TrackMouseLeave { hwnd } => {
                    let mut tme = TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    TrackMouseEvent(&mut tme);
                }
                Win32Action::SetCapture { hwnd } => {
                    SetCapture(hwnd);
                }
                Win32Action::ReleaseCapture => {
                    ReleaseCapture();
                }
                Win32Action::ShowBalloon {
                    bar_hwnd,
                    title,
                    body,
                    already_added,
                } => {
                    show_balloon_notification_raw(bar_hwnd, &title, &body, already_added);
                }
                Win32Action::CleanupNotifyIcon { bar_hwnd } => {
                    cleanup_notify_icon_raw(bar_hwnd);
                }
                Win32Action::ShowContextMenu(snap) => {
                    show_native_context_menu_raw(&snap);
                }
                Win32Action::Shutdown {
                    bar_hwnd,
                    timer_hwnd,
                    cleanup_notify,
                } => {
                    if cleanup_notify {
                        cleanup_notify_icon_raw(bar_hwnd);
                    }
                    DestroyWindow(timer_hwnd);
                    DestroyWindow(bar_hwnd);
                    PostQuitMessage(0);
                }
                Win32Action::Callback { on_event, event } => {
                    (on_event)(event);
                }
            }
        }
    }

    impl OverlayThreadState {
        fn alarm_and_blink_phases(&self) -> (f32, bool) {
            let ms = self.anim_started.elapsed().as_millis() as f32;
            // 720ms smooth sine pulse for alarm
            let pulse = 0.5 - 0.5 * (ms / 720.0 * std::f32::consts::TAU).cos();
            // 800ms step blink for LCD digits
            let blink_on = ((ms as u64) % 800) < 400;
            (pulse, blink_on)
        }

        fn push_anim_timer_actions(&mut self, actions: &mut Vec<Win32Action>) {
            let needs_anim = self.snapshot.is_alarming
                || self.snapshot.blink_time
                || self.snapshot.blink_repeat_count;
            if needs_anim && !self.anim_active {
                self.anim_active = true;
                self.anim_started = Instant::now();
                actions.push(Win32Action::SetTimer {
                    hwnd: self.timer_hwnd,
                    id: ANIM_TIMER_ID,
                    elapse_ms: 80,
                });
            } else if !needs_anim && self.anim_active {
                self.anim_active = false;
                actions.push(Win32Action::KillTimer {
                    hwnd: self.timer_hwnd,
                    id: ANIM_TIMER_ID,
                });
            }
        }

        fn z_order_action(&self) -> Win32Action {
            Win32Action::ApplyZOrder {
                bar_hwnd: self.bar_hwnd,
                timer_hwnd: self.timer_hwnd,
                always_on_top: self.desktop.always_on_top,
            }
        }

        fn context_menu_snapshot(&self) -> ContextMenuSnapshot {
            ContextMenuSnapshot {
                timer_hwnd: self.timer_hwnd,
                control_visible: self.control_visible,
                always_on_top: self.desktop.always_on_top,
                bar_position: self.desktop.bar_position,
                bar_display_id: self.desktop.bar_display_id,
                displays: self.displays.clone(),
                on_event: Arc::clone(&self.on_event),
            }
        }

        fn bar_geometry(&self) -> (i32, i32, u32, u32, f32) {
            if let Some(d) = resolve_bar_display(&self.displays, self.desktop.bar_display_id) {
                let scale = (d.scale_factor as f32 / 100.0).clamp(0.75, 4.0);
                let h = ((BAR_MAX_THICKNESS as f32) * scale).round().max(32.0) as u32;
                let w = d.work_width.max(1) as u32;
                let y = match self.desktop.bar_position {
                    BarPosition::Top => d.work_y,
                    BarPosition::Bottom => d.work_y + d.work_height - h as i32,
                };
                (d.work_x, y, w, h, scale)
            } else {
                (0, 0, 1920, BAR_MAX_THICKNESS, 1.0)
            }
        }

        fn prepare_redraw_bar(&mut self, force: bool) -> Option<LayeredDraw> {
            let (bx, by, bw, bh, scale) = self.bar_geometry();
            let geom_changed = bw != self.bar_width_px
                || bh != self.bar_height_px
                || (scale - self.bar_dpi_scale).abs() > 0.01;
            self.bar_width_px = bw;
            self.bar_height_px = bh;
            self.bar_dpi_scale = scale;

            let is_moving =
                self.snapshot.is_running && !self.snapshot.is_alarming && self.snapshot.total_ms > 0;
            let op_key = (self.desktop.bar_opacity * 100.0).round() as i32;
            let bar_key = (
                self.desktop.bar_position,
                self.desktop.bar_thickness,
                op_key,
                self.snapshot.is_alarming,
                is_moving,
            );
            let key_changed = self.last_bar_key != Some(bar_key);

            let must_draw = force
                || geom_changed
                || key_changed
                || self.snapshot.is_alarming
                || !is_moving;

            let decision = should_update_bar_render(
                self.last_bar_px,
                self.snapshot.bar_progress,
                bw,
                must_draw,
                1.0,
            );

            if !decision.should_update {
                return None;
            }

            self.last_bar_px = Some(decision.next_px);
            self.last_bar_key = Some(bar_key);

            let (pulse, _) = self.alarm_and_blink_phases();
            let render_state = BarRenderState {
                ratio: decision.clamped_ratio,
                is_moving,
                is_alarming: self.snapshot.is_alarming,
                alarm_pulse: pulse,
                bar_position: self.desktop.bar_position,
                bar_thickness_logical: self.desktop.bar_thickness,
                bar_opacity: self.desktop.bar_opacity as f32,
                dpi_scale: scale,
            };

            render_bar_pixmap(bw, bh, &render_state).map(|pixmap| LayeredDraw {
                hwnd: self.bar_hwnd,
                x: bx,
                y: by,
                pixmap,
            })
        }

        fn prepare_redraw_timer(&self) -> Option<LayeredDraw> {
            let (pulse, blink_on) = self.alarm_and_blink_phases();
            let is_dragging = self.drag.as_ref().map(|d| d.dragging).unwrap_or(false);
            let render_state = CornerRenderState {
                snapshot: self.snapshot.clone(),
                body_color: self.desktop.body_color,
                timer_opacity: self.desktop.timer_opacity as f32,
                hover: self.hover,
                is_dragging,
                alarm_pulse: pulse,
                blink_on,
            };
            render_timer_pixmap(self.timer_dpi_scale, &render_state).map(|pixmap| LayeredDraw {
                hwnd: self.timer_hwnd,
                x: self.timer_pos.x,
                y: self.timer_pos.y,
                pixmap,
            })
        }

        fn process_commands(&mut self) -> Vec<Win32Action> {
            let mut actions = Vec::new();
            let mut should_quit = false;
            let mut latest_sync: Option<OverlayStateUpdate> = None;
            let mut reset_pos = false;
            let mut show_menu = false;
            let mut notify_msg: Option<(String, String)> = None;

            while let Ok(cmd) = self.cmd_rx.try_recv() {
                match cmd {
                    OverlayCmd::Sync(upd) => latest_sync = Some(upd),
                    OverlayCmd::ResetTimerPos => reset_pos = true,
                    OverlayCmd::Notify { title, body } => notify_msg = Some((title, body)),
                    OverlayCmd::ShowContextMenu => show_menu = true,
                    OverlayCmd::Shutdown => should_quit = true,
                }
            }

            if should_quit {
                let cleanup_notify = self.notify_icon_added;
                self.notify_icon_added = false;
                actions.push(Win32Action::Shutdown {
                    bar_hwnd: self.bar_hwnd,
                    timer_hwnd: self.timer_hwnd,
                    cleanup_notify,
                });
                return actions;
            }

            if let Some(upd) = latest_sync {
                let prev_ontop = self.desktop.always_on_top;
                let prev_display = self.desktop.bar_display_id;
                let prev_pos = self.desktop.bar_position;
                let prev_alarming = self.snapshot.is_alarming;
                self.snapshot = upd.snapshot;
                self.desktop = upd.desktop;
                self.control_visible = upd.control_visible;

                if prev_ontop != self.desktop.always_on_top
                    || (self.desktop.always_on_top && prev_alarming != self.snapshot.is_alarming)
                {
                    actions.push(self.z_order_action());
                }

                let force_bar = prev_display != self.desktop.bar_display_id
                    || prev_pos != self.desktop.bar_position;
                self.push_anim_timer_actions(&mut actions);
                if let Some(draw) = self.prepare_redraw_bar(force_bar) {
                    actions.push(Win32Action::LayeredDraw(draw));
                }
                if let Some(draw) = self.prepare_redraw_timer() {
                    actions.push(Win32Action::LayeredDraw(draw));
                }
            }

            if reset_pos {
                let (pos, scale) = default_timer_pos(&self.displays);
                self.timer_pos = pos;
                self.timer_dpi_scale = scale;
                self.desktop.timer_position = None;
                if let Some(draw) = self.prepare_redraw_timer() {
                    actions.push(Win32Action::LayeredDraw(draw));
                }
                if self.desktop.always_on_top {
                    actions.push(self.z_order_action());
                }
            }

            if let Some((title, body)) = notify_msg {
                let already_added = self.notify_icon_added;
                self.notify_icon_added = true;
                actions.push(Win32Action::ShowBalloon {
                    bar_hwnd: self.bar_hwnd,
                    title,
                    body,
                    already_added,
                });
                // Windows Shell が通知表示時にタスクバー (Shell_TrayWnd) を最前面へ引き上げるため、
                // 通知直後と 400ms 後のワンショットでのみ TOPMOST を再適用する（常時ポーリングなし・負荷ゼロ）
                if self.desktop.always_on_top {
                    actions.push(self.z_order_action());
                    actions.push(Win32Action::SetTimer {
                        hwnd: self.bar_hwnd,
                        id: TOPMOST_REASSERT_TIMER_ID,
                        elapse_ms: 400,
                    });
                }
            }

            if show_menu {
                actions.push(Win32Action::ShowContextMenu(self.context_menu_snapshot()));
            }

            actions
        }

        fn handle_displays_changed(&mut self, displays: Vec<DisplayInfo>) -> Vec<Win32Action> {
            let mut actions = Vec::new();
            self.displays = displays;
            let (pos, scale) = resolve_timer_pos(&self.displays, self.desktop.timer_position);
            self.timer_pos = pos;
            self.timer_dpi_scale = scale;
            if let Some(draw) = self.prepare_redraw_bar(true) {
                actions.push(Win32Action::LayeredDraw(draw));
            }
            if let Some(draw) = self.prepare_redraw_timer() {
                actions.push(Win32Action::LayeredDraw(draw));
            }
            actions.push(Win32Action::Callback {
                on_event: Arc::clone(&self.on_event),
                event: OverlayCallback::DisplaysChanged(self.displays.clone()),
            });
            actions
        }
    }

    unsafe extern "system" fn bar_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_APP_WAKE => {
                if let Some(actions) = with_state_mut(|st| st.process_commands()) {
                    execute_actions(actions);
                }
                0
            }
            WM_DISPLAYCHANGE | WM_SETTINGCHANGE => {
                let displays = enumerate_displays();
                if let Some(actions) = with_state_mut(|st| st.handle_displays_changed(displays)) {
                    execute_actions(actions);
                }
                0
            }
            WM_TIMER => {
                if wparam == NOTIFY_CLEANUP_TIMER_ID {
                    if let Some(actions) = with_state_mut(|st| {
                        let mut acts = Vec::new();
                        if st.notify_icon_added {
                            st.notify_icon_added = false;
                            acts.push(Win32Action::CleanupNotifyIcon {
                                bar_hwnd: st.bar_hwnd,
                            });
                        }
                        if st.desktop.always_on_top {
                            acts.push(st.z_order_action());
                        }
                        acts
                    }) {
                        execute_actions(actions);
                    }
                } else if wparam == TOPMOST_REASSERT_TIMER_ID {
                    KillTimer(hwnd, TOPMOST_REASSERT_TIMER_ID);
                    if let Some(action) = with_state(|st| {
                        if st.desktop.always_on_top {
                            Some(st.z_order_action())
                        } else {
                            None
                        }
                    })
                    .flatten()
                    {
                        execute_actions(vec![action]);
                    }
                }
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    unsafe extern "system" fn timer_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_TIMER => {
                if wparam == ANIM_TIMER_ID {
                    if let Some(actions) = with_state_mut(|st| {
                        let mut acts = Vec::new();
                        if st.snapshot.is_alarming {
                            if let Some(draw) = st.prepare_redraw_bar(true) {
                                acts.push(Win32Action::LayeredDraw(draw));
                            }
                        }
                        if let Some(draw) = st.prepare_redraw_timer() {
                            acts.push(Win32Action::LayeredDraw(draw));
                        }
                        acts
                    }) {
                        execute_actions(actions);
                    }
                }
                0
            }
            WM_DPICHANGED => {
                let Some(_dpi_guard) = DpiChangeGuard::enter() else {
                    return 0;
                };
                let raw_dpi = (wparam & 0xffff) as u32;
                let new_dpi = if raw_dpi == 0 { 96 } else { raw_dpi };
                let new_scale = (new_dpi as f32 / 96.0).clamp(0.75, 4.0);
                let suggested = if lparam != 0 {
                    Some(*(lparam as *const RECT))
                } else {
                    None
                };

                if let Some(actions) = with_state_mut(|st| {
                    let old_scale = st.timer_dpi_scale;
                    if (new_scale - old_scale).abs() < 0.001 {
                        return Vec::new();
                    }

                    st.timer_dpi_scale = new_scale;
                    let mut is_dragging = false;
                    if let Some(drag) = st.drag.as_mut() {
                        let (next_ox, next_oy) = scale_drag_offset_on_dpi_change(
                            drag.offset_x,
                            drag.offset_y,
                            old_scale,
                            new_scale,
                        );
                        drag.offset_x = next_ox;
                        drag.offset_y = next_oy;
                        if drag.dragging {
                            is_dragging = true;
                            let mut cur: POINT = zeroed();
                            GetCursorPos(&mut cur);
                            st.timer_pos = Point2D {
                                x: cur.x - drag.offset_x,
                                y: cur.y - drag.offset_y,
                            };
                        }
                    }

                    if !is_dragging {
                        if let Some(rc) = suggested {
                            st.timer_pos = Point2D {
                                x: rc.left,
                                y: rc.top,
                            };
                        }
                    }

                    let mut acts = Vec::new();
                    if let Some(draw) = st.prepare_redraw_timer() {
                        acts.push(Win32Action::LayeredDraw(draw));
                    }
                    acts
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_SETCURSOR => {
                let hover = with_state(|st| {
                    (
                        st.hover,
                        st.drag.as_ref().map(|d| d.dragging).unwrap_or(false),
                    )
                })
                .unwrap_or((CornerHoverTarget::None, false));
                let cursor_id = if hover.1 {
                    IDC_SIZEALL
                } else {
                    match hover.0 {
                        CornerHoverTarget::ToggleBtn
                        | CornerHoverTarget::ResetBtn
                        | CornerHoverTarget::SettingsBtn => IDC_HAND,
                        CornerHoverTarget::Pill => IDC_ARROW,
                        CornerHoverTarget::None => IDC_ARROW,
                    }
                };
                SetCursor(LoadCursorW(null_mut(), cursor_id));
                1
            }
            WM_MOUSEMOVE => {
                let cx = (lparam & 0xffff) as i16 as f32;
                let cy = ((lparam >> 16) & 0xffff) as i16 as f32;

                if let Some(actions) = with_state_mut(|st| {
                    let mut acts = Vec::new();
                    if !st.tracking_mouse {
                        st.tracking_mouse = true;
                        acts.push(Win32Action::TrackMouseLeave { hwnd });
                    }

                    if st.drag.is_some() {
                        let mut started_dragging = false;
                        let mut move_to: Option<(i32, i32)> = None;
                        if let Some(drag) = st.drag.as_mut() {
                            if drag.pressed_target == CornerHoverTarget::Pill {
                                let mut cur: POINT = zeroed();
                                GetCursorPos(&mut cur);
                                if !drag.dragging {
                                    let dx = (cur.x - drag.start_cursor.x) as f32;
                                    let dy = (cur.y - drag.start_cursor.y) as f32;
                                    if dx.hypot(dy) >= 3.0 {
                                        drag.dragging = true;
                                        started_dragging = true;
                                    }
                                }
                                if drag.dragging {
                                    move_to = Some((cur.x - drag.offset_x, cur.y - drag.offset_y));
                                }
                            }
                        }
                        if started_dragging {
                            if let Some(draw) = st.prepare_redraw_timer() {
                                acts.push(Win32Action::LayeredDraw(draw));
                            }
                        }
                        if let Some((nx, ny)) = move_to {
                            if nx != st.timer_pos.x || ny != st.timer_pos.y {
                                st.timer_pos = Point2D { x: nx, y: ny };
                                acts.push(Win32Action::MoveWindow { hwnd, x: nx, y: ny });
                            }
                        }
                        return acts;
                    }

                    let lx = cx / st.timer_dpi_scale;
                    let ly = cy / st.timer_dpi_scale;
                    let next_hover = hit_test_corner_logical(lx, ly);
                    if next_hover != st.hover {
                        st.hover = next_hover;
                        if let Some(draw) = st.prepare_redraw_timer() {
                            acts.push(Win32Action::LayeredDraw(draw));
                        }
                    }
                    acts
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_MOUSELEAVE => {
                if let Some(actions) = with_state_mut(|st| {
                    let mut acts = Vec::new();
                    st.tracking_mouse = false;
                    if st.hover != CornerHoverTarget::None {
                        st.hover = CornerHoverTarget::None;
                        if let Some(draw) = st.prepare_redraw_timer() {
                            acts.push(Win32Action::LayeredDraw(draw));
                        }
                    }
                    acts
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_LBUTTONDOWN => {
                let cx = (lparam & 0xffff) as i16 as f32;
                let cy = ((lparam >> 16) & 0xffff) as i16 as f32;
                if let Some(actions) = with_state_mut(|st| {
                    let lx = cx / st.timer_dpi_scale;
                    let ly = cy / st.timer_dpi_scale;
                    let target = hit_test_corner_logical(lx, ly);
                    let mut cur: POINT = zeroed();
                    GetCursorPos(&mut cur);
                    let mut wr: RECT = zeroed();
                    GetWindowRect(hwnd, &mut wr);
                    st.drag = Some(DragState {
                        start_cursor: cur,
                        offset_x: cur.x - wr.left,
                        offset_y: cur.y - wr.top,
                        dragging: false,
                        pressed_target: target,
                    });
                    vec![Win32Action::SetCapture { hwnd }]
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_LBUTTONUP => {
                let cx = (lparam & 0xffff) as i16 as f32;
                let cy = ((lparam >> 16) & 0xffff) as i16 as f32;
                if let Some(actions) = with_state_mut(|st| {
                    let mut acts = vec![Win32Action::ReleaseCapture];
                    if let Some(drag) = st.drag.take() {
                        if drag.dragging {
                            let pos = st.timer_pos;
                            st.desktop.timer_position = Some(pos);
                            if let Some(draw) = st.prepare_redraw_timer() {
                                acts.push(Win32Action::LayeredDraw(draw));
                            }
                            if st.desktop.always_on_top {
                                acts.push(st.z_order_action());
                            }
                            acts.push(Win32Action::Callback {
                                on_event: Arc::clone(&st.on_event),
                                event: OverlayCallback::TimerPositionSaved(pos),
                            });
                        } else {
                            let lx = cx / st.timer_dpi_scale;
                            let ly = cy / st.timer_dpi_scale;
                            let release_target = hit_test_corner_logical(lx, ly);
                            if release_target == drag.pressed_target {
                                let cb_event = match release_target {
                                    CornerHoverTarget::ToggleBtn => {
                                        Some(OverlayCallback::Command("start-stop".into()))
                                    }
                                    CornerHoverTarget::ResetBtn => {
                                        Some(OverlayCallback::Command("reset".into()))
                                    }
                                    CornerHoverTarget::SettingsBtn => {
                                        Some(OverlayCallback::OpenSettings)
                                    }
                                    _ => None,
                                };
                                if let Some(event) = cb_event {
                                    acts.push(Win32Action::Callback {
                                        on_event: Arc::clone(&st.on_event),
                                        event,
                                    });
                                }
                            }
                        }
                    }
                    acts
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_CAPTURECHANGED => {
                if let Some(actions) = with_state_mut(|st| {
                    let mut acts = Vec::new();
                    if let Some(drag) = st.drag.take() {
                        if drag.dragging {
                            let pos = st.timer_pos;
                            st.desktop.timer_position = Some(pos);
                            if let Some(draw) = st.prepare_redraw_timer() {
                                acts.push(Win32Action::LayeredDraw(draw));
                            }
                            if st.desktop.always_on_top {
                                acts.push(st.z_order_action());
                            }
                            acts.push(Win32Action::Callback {
                                on_event: Arc::clone(&st.on_event),
                                event: OverlayCallback::TimerPositionSaved(pos),
                            });
                        }
                    }
                    acts
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_LBUTTONDBLCLK => {
                let cx = (lparam & 0xffff) as i16 as f32;
                let cy = ((lparam >> 16) & 0xffff) as i16 as f32;
                if let Some(actions) = with_state_mut(|st| {
                    let lx = cx / st.timer_dpi_scale;
                    let ly = cy / st.timer_dpi_scale;
                    let target = hit_test_corner_logical(lx, ly);
                    if target == CornerHoverTarget::Pill {
                        vec![Win32Action::Callback {
                            on_event: Arc::clone(&st.on_event),
                            event: OverlayCallback::OpenSettings,
                        }]
                    } else {
                        Vec::new()
                    }
                }) {
                    execute_actions(actions);
                }
                0
            }
            WM_RBUTTONUP => {
                if let Some(snap) = with_state(|st| st.context_menu_snapshot()) {
                    execute_actions(vec![Win32Action::ShowContextMenu(snap)]);
                }
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn run_overlay_thread(
        initial: OverlayStateUpdate,
        cmd_rx: mpsc::Receiver<OverlayCmd>,
        ready_tx: mpsc::Sender<(usize, Vec<DisplayInfo>)>,
        on_event: Arc<dyn Fn(OverlayCallback)>,
    ) {
        unsafe {
            let hinst: HINSTANCE = GetModuleHandleW(null());

            let bar_class = to_wide("Vbt20NativeBarOverlay");
            let bar_wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(bar_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: null_mut(),
                hCursor: LoadCursorW(null_mut(), IDC_ARROW),
                hbrBackground: null_mut(),
                lpszMenuName: null(),
                lpszClassName: bar_class.as_ptr(),
                hIconSm: null_mut(),
            };
            RegisterClassExW(&bar_wc);

            let timer_class = to_wide("Vbt20NativeTimerOverlay");
            let timer_wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                style: CS_DBLCLKS,
                lpfnWndProc: Some(timer_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: null_mut(),
                hCursor: LoadCursorW(null_mut(), IDC_ARROW),
                hbrBackground: null_mut(),
                lpszMenuName: null(),
                lpszClassName: timer_class.as_ptr(),
                hIconSm: null_mut(),
            };
            RegisterClassExW(&timer_wc);

            let displays = enumerate_displays();
            let (timer_pos, timer_scale) =
                resolve_timer_pos(&displays, initial.desktop.timer_position);

            let topmost_flag = if initial.desktop.always_on_top {
                WS_EX_TOPMOST
            } else {
                0
            };

            let bar_ex = WS_EX_LAYERED
                | WS_EX_TRANSPARENT
                | WS_EX_TOOLWINDOW
                | WS_EX_NOACTIVATE
                | topmost_flag;
            let bar_title = to_wide("VBT20 Bar Overlay");
            let bar_hwnd = CreateWindowExW(
                bar_ex,
                bar_class.as_ptr(),
                bar_title.as_ptr(),
                WS_POPUP,
                0,
                0,
                1920,
                BAR_MAX_THICKNESS as i32,
                null_mut(),
                null_mut(),
                hinst,
                null(),
            );

            let timer_ex = WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | topmost_flag;
            let timer_title = to_wide("VBT20 Timer Overlay");
            let timer_hwnd = CreateWindowExW(
                timer_ex,
                timer_class.as_ptr(),
                timer_title.as_ptr(),
                WS_POPUP,
                timer_pos.x,
                timer_pos.y,
                ((TIMER_WIDTH as f32) * timer_scale).round() as i32,
                ((TIMER_HEIGHT as f32) * timer_scale).round() as i32,
                null_mut(),
                null_mut(),
                hinst,
                null(),
            );

            let mut state = OverlayThreadState {
                bar_hwnd,
                timer_hwnd,
                cmd_rx,
                on_event,
                displays: displays.clone(),
                snapshot: initial.snapshot,
                desktop: initial.desktop,
                control_visible: initial.control_visible,
                bar_width_px: 0,
                bar_height_px: 0,
                bar_dpi_scale: 1.0,
                last_bar_px: None,
                last_bar_key: None,
                timer_dpi_scale: timer_scale,
                timer_pos,
                hover: CornerHoverTarget::None,
                tracking_mouse: false,
                drag: None,
                anim_active: false,
                anim_started: Instant::now(),
                notify_icon_added: false,
            };

            let mut init_actions = Vec::new();
            if let Some(draw) = state.prepare_redraw_bar(true) {
                init_actions.push(Win32Action::LayeredDraw(draw));
            }
            if let Some(draw) = state.prepare_redraw_timer() {
                init_actions.push(Win32Action::LayeredDraw(draw));
            }
            state.push_anim_timer_actions(&mut init_actions);
            let insert_after = if state.desktop.always_on_top {
                HWND_TOPMOST
            } else {
                HWND_NOTOPMOST
            };

            STATE.with(|cell| {
                *cell.borrow_mut() = Some(state);
            });

            execute_actions(init_actions);

            ShowWindow(bar_hwnd, SW_SHOWNOACTIVATE);
            ShowWindow(timer_hwnd, SW_SHOWNOACTIVATE);
            SetWindowPos(
                bar_hwnd,
                insert_after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            SetWindowPos(
                timer_hwnd,
                insert_after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );

            let _ = ready_tx.send((bar_hwnd as usize, displays));

            let mut msg: MSG = zeroed();
            while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            STATE.with(|cell| {
                if let Ok(mut guard) = cell.try_borrow_mut() {
                    *guard = None;
                }
            });
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{OverlayCallback, OverlayStateUpdate};
    use crate::types::DisplayInfo;

    pub struct NativeOverlayHandle;

    impl NativeOverlayHandle {
        pub fn start(
            _initial: OverlayStateUpdate,
            _on_event: impl Fn(OverlayCallback) + Send + 'static,
        ) -> (Self, Vec<DisplayInfo>) {
            (
                Self,
                vec![DisplayInfo {
                    id: 0,
                    label: "Primary Display".into(),
                    is_primary: true,
                    width: 1920,
                    height: 1080,
                    x: 0,
                    y: 0,
                    work_x: 0,
                    work_y: 0,
                    work_width: 1920,
                    work_height: 1040,
                    scale_factor: 100,
                }],
            )
        }

        pub fn sync(&self, _update: OverlayStateUpdate) {}
        pub fn reset_timer_position(&self) {}
        pub fn notify(&self, _title: String, _body: String) {}
        pub fn show_context_menu(&self) {}
        pub fn shutdown(&self) {}
    }
}

pub use imp::NativeOverlayHandle;

#[cfg(test)]
mod tests {
    use super::scale_drag_offset_on_dpi_change;

    #[test]
    fn drag_offset_scales_proportionally_across_dpi_monitors() {
        // 100% -> 150%: center grab (110, 25) scales to (165, 38)
        assert_eq!(scale_drag_offset_on_dpi_change(110, 25, 1.0, 1.5), (165, 38));
        // 150% -> 100%: center grab (165, 38) scales back to (110, 25)
        assert_eq!(scale_drag_offset_on_dpi_change(165, 38, 1.5, 1.0), (110, 25));
        // 100% -> 200%: clamps within new window dimensions (440x100 -> max 439x99)
        assert_eq!(scale_drag_offset_on_dpi_change(250, 60, 1.0, 2.0), (439, 99));
        // Negative offset clamps to 0
        assert_eq!(scale_drag_offset_on_dpi_change(-10, -5, 1.0, 1.25), (0, 0));
    }
}
