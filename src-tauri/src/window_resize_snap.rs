//! Native Windows WM_SIZING magnetic resize snapping for the main window.
//!
//! - Monitor work-area edges (left/right/top/bottom, DWM visible-border adjusted)
//!   snap app-wide whenever resizing.
//! - Live CHZZK video aspect-ratio snapping (dynamically matching each active
//!   stream's `videoWidth / videoHeight`, including portrait mobile broadcasts)
//!   applies only while watching CHZZK.
//! - Holding Alt temporarily bypasses snapping so pixel-exact sizing stays easy.

use serde::Deserialize;
use std::sync::{Arc, Mutex};
use tauri::{Manager, Webview};

const SNAP_THRESHOLD_LOGICAL: f64 = 14.0;
const MIN_INNER_WIDTH_LOGICAL: f64 = 960.0;
const MIN_INNER_HEIGHT_LOGICAL: f64 = 640.0;
const MAX_TARGETS: usize = 8;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoSnapTarget {
    /// Linear relation from client width (logical px) to video pane width:
    ///   avail = max(0, client_w - offset_x)
    ///   video_w = clamp(avail * scale_x, min_w, max(min_w, avail - reserve_x))
    pub scale_x: f64,
    pub offset_x: f64,
    pub min_w: f64,
    pub reserve_x: f64,
    /// Linear relation from client height (logical px) to video pane height:
    ///   avail = max(0, client_h - offset_y)
    ///   video_h = clamp(avail * scale_y, min_h, max(min_h, avail - reserve_y))
    pub scale_y: f64,
    pub offset_y: f64,
    pub min_h: f64,
    pub reserve_y: f64,
    /// Actual stream aspect ratio (`videoWidth / videoHeight`), e.g. 16/9 or 9/16.
    pub aspect_ratio: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowResizeSnapProfile {
    pub targets: Vec<VideoSnapTarget>,
}

impl VideoSnapTarget {
    fn valid(&self) -> bool {
        let nums = [
            self.scale_x,
            self.offset_x,
            self.min_w,
            self.reserve_x,
            self.scale_y,
            self.offset_y,
            self.min_h,
            self.reserve_y,
            self.aspect_ratio,
        ];
        nums.iter().all(|v| v.is_finite())
            && self.scale_x > 0.05
            && self.scale_x <= 1.0001
            && self.scale_y > 0.05
            && self.scale_y <= 1.0001
            && self.offset_x >= 0.0
            && self.offset_x <= 4096.0
            && self.offset_y >= 0.0
            && self.offset_y <= 4096.0
            && self.min_w >= 0.0
            && self.min_w <= 4096.0
            && self.min_h >= 0.0
            && self.min_h <= 4096.0
            && self.reserve_x >= 0.0
            && self.reserve_x <= 4096.0
            && self.reserve_y >= 0.0
            && self.reserve_y <= 4096.0
            && self.aspect_ratio >= 0.2
            && self.aspect_ratio <= 5.0
    }

    fn eval_axis(client: f64, scale: f64, offset: f64, min_v: f64, reserve: f64) -> f64 {
        let avail = (client - offset).max(0.0);
        let upper = (avail - reserve).max(min_v);
        (avail * scale).clamp(min_v, upper)
    }

    fn video_w(&self, client_w: f64) -> f64 {
        Self::eval_axis(client_w, self.scale_x, self.offset_x, self.min_w, self.reserve_x)
    }

    fn video_h(&self, client_h: f64) -> f64 {
        Self::eval_axis(client_h, self.scale_y, self.offset_y, self.min_h, self.reserve_y)
    }

    fn solve_axis(target_video: f64, scale: f64, offset: f64, min_v: f64, reserve: f64) -> Vec<f64> {
        let mut results = Vec::with_capacity(2);
        if !target_video.is_finite() || target_video < min_v - 0.5 || target_video <= 1.0 {
            return results;
        }
        // Regime 1: proportional track (`avail * scale == target_video`, peer >= reserve).
        let avail_prop = target_video / scale;
        if avail_prop - target_video >= reserve - 0.5 {
            let client = offset + avail_prop;
            if client.is_finite() && client > 0.0 {
                results.push(client);
            }
        }
        // Regime 2: peer clamped at its minimum (`avail - reserve == target_video`).
        if reserve > 0.0 && scale < 0.9999 {
            let avail_res = target_video + reserve;
            if avail_res * (1.0 - scale) <= reserve + 0.5 {
                let client = offset + avail_res;
                if client.is_finite()
                    && client > 0.0
                    && results.iter().all(|prev| (prev - client).abs() > 0.5)
                {
                    results.push(client);
                }
            }
        }
        results
    }

    fn ideal_client_widths(&self, client_h: f64) -> Vec<f64> {
        let vh = self.video_h(client_h);
        if vh <= 1.0 {
            return Vec::new();
        }
        Self::solve_axis(
            vh * self.aspect_ratio,
            self.scale_x,
            self.offset_x,
            self.min_w,
            self.reserve_x,
        )
    }

    fn ideal_client_heights(&self, client_w: f64) -> Vec<f64> {
        let vw = self.video_w(client_w);
        if vw <= 1.0 {
            return Vec::new();
        }
        Self::solve_axis(
            vw / self.aspect_ratio,
            self.scale_y,
            self.offset_y,
            self.min_h,
            self.reserve_y,
        )
    }
}

impl WindowResizeSnapProfile {
    fn sanitized(self) -> Option<Self> {
        let targets: Vec<VideoSnapTarget> = self
            .targets
            .into_iter()
            .filter(VideoSnapTarget::valid)
            .take(MAX_TARGETS)
            .collect();
        (!targets.is_empty()).then_some(Self { targets })
    }
}

#[derive(Clone, Default)]
pub struct WindowResizeSnapState {
    profile: Arc<Mutex<Option<WindowResizeSnapProfile>>>,
}

impl WindowResizeSnapState {
    pub fn set_profile(&self, profile: Option<WindowResizeSnapProfile>) {
        if let Ok(mut slot) = self.profile.lock() {
            *slot = profile.and_then(WindowResizeSnapProfile::sanitized);
        }
    }
}

#[tauri::command]
pub fn set_chzzk_window_resize_snap(
    window: Webview,
    profile: Option<WindowResizeSnapProfile>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("메인 창에서만 창 크기 맞춤을 설정할 수 있습니다.".into());
    }
    if let Some(state) = window.app_handle().try_state::<WindowResizeSnapState>() {
        state.set_profile(profile);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PixelRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct BorderInsets {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

const EDGE_LEFT: usize = 1;
const EDGE_RIGHT: usize = 2;
const EDGE_TOP: usize = 3;
const EDGE_TOPLEFT: usize = 4;
const EDGE_TOPRIGHT: usize = 5;
const EDGE_BOTTOM: usize = 6;
const EDGE_BOTTOMLEFT: usize = 7;
const EDGE_BOTTOMRIGHT: usize = 8;

fn drags_left(edge: usize) -> bool {
    matches!(edge, EDGE_LEFT | EDGE_TOPLEFT | EDGE_BOTTOMLEFT)
}
fn drags_right(edge: usize) -> bool {
    matches!(edge, EDGE_RIGHT | EDGE_TOPRIGHT | EDGE_BOTTOMRIGHT)
}
fn drags_top(edge: usize) -> bool {
    matches!(edge, EDGE_TOP | EDGE_TOPLEFT | EDGE_TOPRIGHT)
}
fn drags_bottom(edge: usize) -> bool {
    matches!(edge, EDGE_BOTTOM | EDGE_BOTTOMLEFT | EDGE_BOTTOMRIGHT)
}

fn apply_width(rect: &mut PixelRect, edge: usize, new_outer_w: i32, min_outer_w: i32) -> bool {
    if new_outer_w < min_outer_w {
        return false;
    }
    if drags_left(edge) {
        let next = rect.right - new_outer_w;
        if next != rect.left {
            rect.left = next;
            return true;
        }
    } else if drags_right(edge) {
        let next = rect.left + new_outer_w;
        if next != rect.right {
            rect.right = next;
            return true;
        }
    }
    false
}

fn apply_height(rect: &mut PixelRect, edge: usize, new_outer_h: i32, min_outer_h: i32) -> bool {
    if new_outer_h < min_outer_h {
        return false;
    }
    if drags_top(edge) {
        let next = rect.bottom - new_outer_h;
        if next != rect.top {
            rect.top = next;
            return true;
        }
    } else if drags_bottom(edge) {
        let next = rect.top + new_outer_h;
        if next != rect.bottom {
            rect.bottom = next;
            return true;
        }
    }
    false
}

fn compute_snapped_rect(
    mut rect: PixelRect,
    edge: usize,
    scale: f64,
    work: PixelRect,
    insets: BorderInsets,
    nc_w: i32,
    nc_h: i32,
    profile: Option<&WindowResizeSnapProfile>,
) -> (PixelRect, bool) {
    let scale = if scale.is_finite() && scale > 0.1 { scale } else { 1.0 };
    let threshold = (SNAP_THRESHOLD_LOGICAL * scale).round().max(4.0) as i32;
    let min_outer_w = (MIN_INNER_WIDTH_LOGICAL * scale).round() as i32 + nc_w;
    let min_outer_h = (MIN_INNER_HEIGHT_LOGICAL * scale).round() as i32 + nc_h;
    let mut changed = false;
    let mut snapped_x = false;
    let mut snapped_y = false;

    // 1) App-wide monitor work-area edge snap (using DWM visible border insets).
    if drags_left(edge) {
        let visible_left = rect.left + insets.left;
        if (visible_left - work.left).abs() <= threshold {
            let next_left = work.left - insets.left;
            if rect.right - next_left >= min_outer_w {
                if rect.left != next_left {
                    rect.left = next_left;
                    changed = true;
                }
                snapped_x = true;
            }
        }
    } else if drags_right(edge) {
        let visible_right = rect.right - insets.right;
        if (visible_right - work.right).abs() <= threshold {
            let next_right = work.right + insets.right;
            if next_right - rect.left >= min_outer_w {
                if rect.right != next_right {
                    rect.right = next_right;
                    changed = true;
                }
                snapped_x = true;
            }
        }
    }

    if drags_top(edge) {
        let visible_top = rect.top + insets.top;
        if (visible_top - work.top).abs() <= threshold {
            let next_top = work.top - insets.top;
            if rect.bottom - next_top >= min_outer_h {
                if rect.top != next_top {
                    rect.top = next_top;
                    changed = true;
                }
                snapped_y = true;
            }
        }
    } else if drags_bottom(edge) {
        let visible_bottom = rect.bottom - insets.bottom;
        if (visible_bottom - work.bottom).abs() <= threshold {
            let next_bottom = work.bottom + insets.bottom;
            if next_bottom - rect.top >= min_outer_h {
                if rect.bottom != next_bottom {
                    rect.bottom = next_bottom;
                    changed = true;
                }
                snapped_y = true;
            }
        }
    }

    // 2) CHZZK live stream aspect-ratio snap (active only while watching CHZZK).
    let Some(profile) = profile.filter(|p| !p.targets.is_empty()) else {
        return (rect, changed);
    };

    let has_x = drags_left(edge) || drags_right(edge);
    let has_y = drags_top(edge) || drags_bottom(edge);
    let current_outer_w = rect.right - rect.left;
    let current_outer_h = rect.bottom - rect.top;
    let client_w = (current_outer_w - nc_w).max(1) as f64 / scale;
    let client_h = (current_outer_h - nc_h).max(1) as f64 / scale;

    let best_width = || -> Option<(i32, i32)> {
        let mut best: Option<(i32, i32)> = None;
        for target in &profile.targets {
            for ideal_client_w in target.ideal_client_widths(client_h) {
                let outer_w = (ideal_client_w * scale).round() as i32 + nc_w;
                if outer_w < min_outer_w {
                    continue;
                }
                let delta = (outer_w - current_outer_w).abs();
                if delta <= threshold && best.is_none_or(|(best_d, _)| delta < best_d) {
                    best = Some((delta, outer_w));
                }
            }
        }
        best
    };

    let best_height = || -> Option<(i32, i32)> {
        let mut best: Option<(i32, i32)> = None;
        for target in &profile.targets {
            for ideal_client_h in target.ideal_client_heights(client_w) {
                let outer_h = (ideal_client_h * scale).round() as i32 + nc_h;
                if outer_h < min_outer_h {
                    continue;
                }
                let delta = (outer_h - current_outer_h).abs();
                if delta <= threshold && best.is_none_or(|(best_d, _)| delta < best_d) {
                    best = Some((delta, outer_h));
                }
            }
        }
        best
    };

    match (has_x && !snapped_x, has_y && !snapped_y) {
        (true, false) => {
            if let Some((_, outer_w)) = best_width() {
                changed |= apply_width(&mut rect, edge, outer_w, min_outer_w);
            }
        }
        (false, true) => {
            if let Some((_, outer_h)) = best_height() {
                changed |= apply_height(&mut rect, edge, outer_h, min_outer_h);
            }
        }
        (true, true) => {
            match (best_width(), best_height()) {
                (Some((dw, outer_w)), Some((dh, outer_h))) => {
                    if dw <= dh {
                        changed |= apply_width(&mut rect, edge, outer_w, min_outer_w);
                    } else {
                        changed |= apply_height(&mut rect, edge, outer_h, min_outer_h);
                    }
                }
                (Some((_, outer_w)), None) => {
                    changed |= apply_width(&mut rect, edge, outer_w, min_outer_w);
                }
                (None, Some((_, outer_h))) => {
                    changed |= apply_height(&mut rect, edge, outer_h, min_outer_h);
                }
                (None, None) => {}
            }
        }
        (false, false) => {}
    }

    (rect, changed)
}

#[cfg(windows)]
pub(crate) fn install(view: &tauri::WebviewWindow, state: WindowResizeSnapState) -> tauri::Result<()> {
    use windows::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
            Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        },
        UI::{
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_MENU},
            Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{GetClientRect, GetWindowRect, WM_NCDESTROY, WM_SIZING},
        },
    };

    const SUBCLASS_ID: usize = 0x41545353; // ATSS: Atsumi Window Resize Snap

    struct HookState {
        profile: Arc<Mutex<Option<WindowResizeSnapProfile>>>,
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        id: usize,
        data: usize,
    ) -> LRESULT {
        if message == WM_NCDESTROY {
            let _ = RemoveWindowSubclass(hwnd, Some(window_proc), id);
            drop(Box::from_raw(data as *mut HookState));
            return DefSubclassProc(hwnd, message, wparam, lparam);
        }
        if message != WM_SIZING || lparam.0 == 0 {
            return DefSubclassProc(hwnd, message, wparam, lparam);
        }

        let base = DefSubclassProc(hwnd, message, wparam, lparam);

        // Alt temporarily suspends magnetic snapping for pixel-free adjustment.
        if (GetAsyncKeyState(VK_MENU.0 as i32) as u16) & 0x8000 != 0 {
            return base;
        }

        let rect_ptr = lparam.0 as *mut RECT;
        let incoming = *rect_ptr;

        let mut win_rect = RECT::default();
        let mut client_rect = RECT::default();
        if GetWindowRect(hwnd, &mut win_rect).is_err() || GetClientRect(hwnd, &mut client_rect).is_err() {
            return base;
        }
        let nc_w = ((win_rect.right - win_rect.left) - (client_rect.right - client_rect.left)).max(0);
        let nc_h = ((win_rect.bottom - win_rect.top) - (client_rect.bottom - client_rect.top)).max(0);

        let mut ext_rect = RECT::default();
        let insets = if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut ext_rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok()
        {
            BorderInsets {
                left: (ext_rect.left - win_rect.left).max(0),
                top: (ext_rect.top - win_rect.top).max(0),
                right: (win_rect.right - ext_rect.right).max(0),
                bottom: (win_rect.bottom - ext_rect.bottom).max(0),
            }
        } else {
            BorderInsets::default()
        };

        let monitor = MonitorFromRect(&incoming, MONITOR_DEFAULTTONEAREST);
        let mut monitor_info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut monitor_info).as_bool() {
            return base;
        }
        let work = PixelRect {
            left: monitor_info.rcWork.left,
            top: monitor_info.rcWork.top,
            right: monitor_info.rcWork.right,
            bottom: monitor_info.rcWork.bottom,
        };

        let dpi = GetDpiForWindow(hwnd);
        let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };

        let hook = &*(data as *const HookState);
        let profile = hook.profile.try_lock().ok().and_then(|guard| guard.clone());

        let (snapped, changed) = compute_snapped_rect(
            PixelRect {
                left: incoming.left,
                top: incoming.top,
                right: incoming.right,
                bottom: incoming.bottom,
            },
            wparam.0,
            scale,
            work,
            insets,
            nc_w,
            nc_h,
            profile.as_ref(),
        );

        if changed {
            (*rect_ptr).left = snapped.left;
            (*rect_ptr).top = snapped.top;
            (*rect_ptr).right = snapped.right;
            (*rect_ptr).bottom = snapped.bottom;
            return LRESULT(1);
        }
        base
    }

    let host = view.hwnd()?.0 as usize;
    let profile = state.profile.clone();
    view.with_webview(move |_| unsafe {
        let hwnd = HWND(host as *mut std::ffi::c_void);
        let mut existing = 0;
        if GetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, Some(&mut existing)).as_bool() {
            return;
        }
        let boxed = Box::into_raw(Box::new(HookState { profile }));
        if !SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, boxed as usize).as_bool() {
            drop(Box::from_raw(boxed));
            tracing::warn!("could not install native window resize snapping");
        }
    })
}

#[cfg(not(windows))]
pub(crate) fn install(_: &tauri::WebviewWindow, _: WindowResizeSnapState) -> tauri::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn work_1080p() -> PixelRect {
        PixelRect { left: 0, top: 0, right: 1920, bottom: 1040 }
    }

    fn dwm_insets() -> BorderInsets {
        BorderInsets { left: 7, top: 0, right: 7, bottom: 7 }
    }

    #[test]
    fn monitor_work_area_edges_snap_app_wide_accounting_for_dwm_insets() {
        let rect = PixelRect { left: 100, top: 50, right: 1916, bottom: 1038 };
        // Dragging bottom-right corner near 1920x1040 work area with 7px invisible border.
        // Visible right is 1916 - 7 = 1909 (11px from 1920 <= 14px).
        // Visible bottom is 1038 - 7 = 1031 (9px from 1040 <= 14px).
        let (snapped, changed) = compute_snapped_rect(
            rect,
            EDGE_BOTTOMRIGHT,
            1.0,
            work_1080p(),
            dwm_insets(),
            16,
            39,
            None,
        );
        assert!(changed);
        assert_eq!(snapped.right - dwm_insets().right, 1920);
        assert_eq!(snapped.bottom - dwm_insets().bottom, 1040);
    }

    #[test]
    fn monitor_edge_outside_threshold_does_not_snap() {
        let rect = PixelRect { left: 100, top: 50, right: 1890, bottom: 900 };
        let (snapped, changed) = compute_snapped_rect(
            rect,
            EDGE_RIGHT,
            1.0,
            work_1080p(),
            dwm_insets(),
            16,
            39,
            None,
        );
        assert!(!changed);
        assert_eq!(snapped, rect);
    }

    #[test]
    fn chzzk_landscape_16_9_snaps_width_for_horizontal_split() {
        // Horizontal split: video 70%, divider 10px, immersive pad 8px => offset_x = 18.
        // At client_h = 720, ideal video_w = 1280 => avail = 1280 / 0.7 = 1828.57 => client_w = 1846.57.
        let profile = WindowResizeSnapProfile {
            targets: vec![VideoSnapTarget {
                scale_x: 0.7,
                offset_x: 18.0,
                min_w: 160.0,
                reserve_x: 160.0,
                scale_y: 1.0,
                offset_y: 0.0,
                min_h: 90.0,
                reserve_y: 0.0,
                aspect_ratio: 16.0 / 9.0,
            }],
        };
        let nc_w = 16;
        let nc_h = 39;
        let client_h = 720;
        let near_client_w = 1840; // ~7px away from 1847
        let rect = PixelRect {
            left: 20,
            top: 40,
            right: 20 + near_client_w + nc_w,
            bottom: 40 + client_h + nc_h,
        };
        let (snapped, changed) = compute_snapped_rect(
            rect,
            EDGE_RIGHT,
            1.0,
            PixelRect { left: 0, top: 0, right: 2560, bottom: 1400 },
            BorderInsets::default(),
            nc_w,
            nc_h,
            Some(&profile),
        );
        assert!(changed);
        let snapped_client_w = (snapped.right - snapped.left) - nc_w;
        assert_eq!(snapped_client_w, 1847);
    }

    #[test]
    fn chzzk_mobile_portrait_9_16_snaps_width_dynamically() {
        // Mobile portrait broadcast (1080x1920 -> aspect_ratio = 9/16 = 0.5625).
        // Video 50%, chat 50%, offset_x = 18, client_h = 800 => ideal video_w = 450
        // => avail = 900 => client_w = 918 (note: below min inner 960, try client_h = 900 => video_w = 506.25 => avail = 1012.5 => client_w = 1030.5 -> 1031).
        let profile = WindowResizeSnapProfile {
            targets: vec![VideoSnapTarget {
                scale_x: 0.5,
                offset_x: 18.0,
                min_w: 160.0,
                reserve_x: 160.0,
                scale_y: 1.0,
                offset_y: 0.0,
                min_h: 90.0,
                reserve_y: 0.0,
                aspect_ratio: 9.0 / 16.0,
            }],
        };
        let nc_w = 16;
        let nc_h = 39;
        let client_h = 900;
        let rect = PixelRect {
            left: 100,
            top: 40,
            right: 100 + 1024 + nc_w, // 7px away from 1031
            bottom: 40 + client_h + nc_h,
        };
        let (snapped, changed) = compute_snapped_rect(
            rect,
            EDGE_RIGHT,
            1.0,
            PixelRect { left: 0, top: 0, right: 2560, bottom: 1400 },
            BorderInsets::default(),
            nc_w,
            nc_h,
            Some(&profile),
        );
        assert!(changed);
        assert_eq!((snapped.right - snapped.left) - nc_w, 1031);
    }

    #[test]
    fn chzzk_reserve_clamped_chat_solves_exact_video_width() {
        // Chat pinned at min 160px because share is 0.90:
        // At client_h = 720, 16:9 => ideal video_w = 1280.
        // Proportional would give chat = 142 < 160, so reserve regime gives avail = 1280 + 160 = 1440 => client_w = 1458.
        let target = VideoSnapTarget {
            scale_x: 0.9,
            offset_x: 18.0,
            min_w: 160.0,
            reserve_x: 160.0,
            scale_y: 1.0,
            offset_y: 0.0,
            min_h: 90.0,
            reserve_y: 0.0,
            aspect_ratio: 16.0 / 9.0,
        };
        let widths = target.ideal_client_widths(720.0);
        assert_eq!(widths.len(), 1);
        assert!((widths[0] - 1458.0).abs() < 0.01);
    }

    #[test]
    fn vertical_edge_drag_snaps_height_to_match_video_aspect() {
        // Chat hidden: scale_x = 1.0, offset_x = 8, scale_y = 1.0, offset_y = 0.
        // At client_w = 1288 -> video_w = 1280 -> ideal video_h = 720 -> client_h = 720.
        let profile = WindowResizeSnapProfile {
            targets: vec![VideoSnapTarget {
                scale_x: 1.0,
                offset_x: 8.0,
                min_w: 0.0,
                reserve_x: 0.0,
                scale_y: 1.0,
                offset_y: 0.0,
                min_h: 0.0,
                reserve_y: 0.0,
                aspect_ratio: 16.0 / 9.0,
            }],
        };
        let nc_w = 16;
        let nc_h = 39;
        let rect = PixelRect {
            left: 100,
            top: 40,
            right: 100 + 1288 + nc_w,
            bottom: 40 + 729 + nc_h, // 9px from 720
        };
        let (snapped, changed) = compute_snapped_rect(
            rect,
            EDGE_BOTTOM,
            1.0,
            PixelRect { left: 0, top: 0, right: 2560, bottom: 1400 },
            BorderInsets::default(),
            nc_w,
            nc_h,
            Some(&profile),
        );
        assert!(changed);
        assert_eq!((snapped.bottom - snapped.top) - nc_h, 720);
    }
}
