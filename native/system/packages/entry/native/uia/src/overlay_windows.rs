//! Win32 layered click-through HUD with mandatory verified `WDA_EXCLUDEFROMCAPTURE`.

use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION,
    ANTIALIASED_QUALITY, CLIP_DEFAULT_PRECIS, CreateCompatibleDC, CreateDIBSection, CreateFontW,
    DIB_RGB_COLORS, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER,
    DEFAULT_CHARSET, DEFAULT_PITCH, DeleteDC, DeleteObject, DrawTextW, FF_SWISS, FW_SEMIBOLD,
    GetDC, HBITMAP, HDC, HFONT, HGDIOBJ, OUT_DEFAULT_PRECIS, ReleaseDC, SelectObject, SetBkMode,
    SetTextColor, TRANSPARENT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, HWND_TOPMOST,
    MSG, PM_NOREMOVE, PeekMessageW, PostMessageW, PostQuitMessage, RegisterClassExW, SW_HIDE,
    SWP_NOACTIVATE, SWP_SHOWWINDOW, SetWindowDisplayAffinity, SetWindowPos, ShowWindow,
    TranslateMessage, ULW_ALPHA, UnregisterClassW, UpdateLayeredWindow, WDA_EXCLUDEFROMCAPTURE,
    WM_APP, WM_DESTROY, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::PCWSTR;

use crate::overlay::{
    OverlayResult, OverlayTargetRequest, PILL_PADDING_X, PillRect, failure, render_overlay_chrome,
};

const WM_OVERLAY_WAKE: u32 = WM_APP + 1;
const OVERLAY_REPLY_TIMEOUT: Duration = Duration::from_secs(5);

static CLASS_SEQ: AtomicU64 = AtomicU64::new(1);

fn wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

struct DpiAwarenessGuard {
    previous: DPI_AWARENESS_CONTEXT,
    active: bool,
}

impl DpiAwarenessGuard {
    fn enter() -> Self {
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        Self {
            previous,
            active: !previous.is_invalid(),
        }
    }
}

impl Drop for DpiAwarenessGuard {
    fn drop(&mut self) {
        if self.active {
            let _restored = unsafe { SetThreadDpiAwarenessContext(self.previous) };
        }
    }
}

struct MemorySurface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut u8,
    len: usize,
}

impl MemorySurface {
    fn new(screen_dc: HDC, width: u32, height: u32) -> OverlayResult<Self> {
        let bytes = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(|| failure("INVALID_ARGUMENT", "Overlay bitmap dimensions overflowed."))?;
        let dc = unsafe { CreateCompatibleDC(Some(screen_dc)) };
        if dc.is_invalid() {
            return Err(failure(
                "OPERATION_FAILED",
                "CreateCompatibleDC failed for overlay surface.",
            ));
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // Top-down BGRA rows.
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = ptr::null_mut();
        let bitmap =
            unsafe { CreateDIBSection(Some(screen_dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) }
                .map_err(|_| {
                    let _deleted = unsafe { DeleteDC(dc) };
                    failure(
                        "OPERATION_FAILED",
                        "CreateDIBSection failed for overlay surface.",
                    )
                })?;
        if bits.is_null() {
            let _obj = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
            let _deleted = unsafe { DeleteDC(dc) };
            return Err(failure(
                "OPERATION_FAILED",
                "CreateDIBSection returned a null pixel pointer.",
            ));
        }
        let previous = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
        Ok(Self {
            dc,
            bitmap,
            previous,
            bits: bits.cast::<u8>(),
            len: bytes,
        })
    }

    fn pixels_mut(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.bits, self.len) }
    }
}

impl Drop for MemorySurface {
    fn drop(&mut self) {
        let _restored = unsafe { SelectObject(self.dc, self.previous) };
        let _obj = unsafe { DeleteObject(HGDIOBJ(self.bitmap.0)) };
        let _deleted = unsafe { DeleteDC(self.dc) };
    }
}

struct OwnedFont(HFONT);

impl Drop for OwnedFont {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _deleted = unsafe { DeleteObject(HGDIOBJ(self.0.0)) };
        }
    }
}

struct ScreenDc(HDC);

impl Drop for ScreenDc {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _released = unsafe { ReleaseDC(None, self.0) };
        }
    }
}

unsafe extern "system" fn overlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_DESTROY {
        unsafe { PostQuitMessage(0) };
        return LRESULT(0);
    }
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn create_overlay_window(class_name: &[u16], title: &[u16]) -> OverlayResult<HWND> {
    let instance = unsafe { GetModuleHandleW(None) }
        .map_err(|_| failure("UNAVAILABLE", "GetModuleHandleW failed for overlay window."))?;
    let class = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(overlay_wnd_proc),
        hInstance: instance.into(),
        lpszClassName: PCWSTR(class_name.as_ptr()),
        ..Default::default()
    };
    if unsafe { RegisterClassExW(&class) } == 0 {
        return Err(failure(
            "UNAVAILABLE",
            "RegisterClassExW failed for overlay window.",
        ));
    }
    let hwnd = match unsafe {
        CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title.as_ptr()),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            Some(instance.into()),
            None,
        )
    } {
        Ok(hwnd) => hwnd,
        Err(_) => {
            let _unreg = unsafe { UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(instance.into())) };
            return Err(failure(
                "UNAVAILABLE",
                "CreateWindowExW failed for overlay window.",
            ));
        }
    };
    // Mandatory fail-closed capture exclusion: never display an overlay Windows refuses to exclude.
    if unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) }.is_err() {
        let _destroyed = unsafe { DestroyWindow(hwnd) };
        let _unreg = unsafe { UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(instance.into())) };
        return Err(failure(
            "UNAVAILABLE",
            "Windows refused WDA_EXCLUDEFROMCAPTURE for the overlay window.",
        ));
    }
    Ok(hwnd)
}

fn destroy_overlay_window(hwnd: HWND, class_name: &[u16]) {
    let instance = unsafe { GetModuleHandleW(None) }.ok();
    let _destroyed = unsafe { DestroyWindow(hwnd) };
    if let Some(instance) = instance {
        let _unreg = unsafe { UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(instance.into())) };
    }
}

/// Probes whether this Windows session allows creating a `WDA_EXCLUDEFROMCAPTURE` layered window.
pub(crate) fn overlay_supported() -> bool {
    thread::Builder::new()
        .name("dsh-overlay-probe".to_owned())
        .spawn(|| {
            let _dpi = DpiAwarenessGuard::enter();
            let seq = CLASS_SEQ.fetch_add(1, Ordering::Relaxed);
            let class_name = wide_null(&format!(
                "DshOverlayProbe_{}_{}",
                unsafe { GetCurrentProcessId() },
                seq
            ));
            let title = wide_null("DeepSeek Overlay Probe");
            match create_overlay_window(&class_name, &title) {
                Ok(hwnd) => {
                    destroy_overlay_window(hwnd, &class_name);
                    true
                }
                Err(_) => false,
            }
        })
        .ok()
        .and_then(|worker| worker.join().ok())
        .unwrap_or(false)
}

fn create_ui_font() -> OwnedFont {
    let face = wide_null("Segoe UI");
    let font = unsafe {
        CreateFontW(
            -13,
            0,
            0,
            0,
            FW_SEMIBOLD.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            ANTIALIASED_QUALITY,
            (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
            PCWSTR(face.as_ptr()),
        )
    };
    OwnedFont(font)
}

/// Composites crisp GDI text into the pill rectangle while keeping every touched pixel at alpha `0xFF`.
fn draw_pill_text(
    screen_dc: HDC,
    surface: &mut MemorySurface,
    frame_width: u32,
    pill: PillRect,
    label: &str,
    font: &OwnedFont,
    text_color: [u8; 4],
    bg_color: [u8; 4],
) {
    let inner_width = pill.width.saturating_sub(PILL_PADDING_X.saturating_mul(2));
    let inner_height = pill.height.saturating_sub(2);
    if inner_width < 4 || inner_height < 4 || label.is_empty() {
        return;
    }
    let Ok(mut mask_surface) = MemorySurface::new(screen_dc, inner_width, inner_height) else {
        return;
    };
    mask_surface.pixels_mut().fill(0);
    let prev_font = if !font.0.is_invalid() {
        Some(unsafe { SelectObject(mask_surface.dc, HGDIOBJ(font.0.0)) })
    } else {
        None
    };
    let _bk = unsafe { SetBkMode(mask_surface.dc, TRANSPARENT) };
    let _tc = unsafe { SetTextColor(mask_surface.dc, COLORREF(0x00FF_FFFF)) };
    let mut wide: Vec<u16> = label.encode_utf16().collect();
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: inner_width as i32,
        bottom: inner_height as i32,
    };
    let _drawn = unsafe {
        DrawTextW(
            mask_surface.dc,
            &mut wide,
            &mut rect,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        )
    };
    if let Some(previous) = prev_font {
        let _restored = unsafe { SelectObject(mask_surface.dc, previous) };
    }
    let mask = mask_surface.pixels_mut();
    let dst = surface.pixels_mut();
    let start_x = pill.left.saturating_add(PILL_PADDING_X);
    let start_y = pill.top.saturating_add(1);
    for row in 0..inner_height {
        for col in 0..inner_width {
            let src_idx = (row as usize * inner_width as usize + col as usize) * 4;
            // Take maximum channel luminance as glyph coverage and force full opacity on ULW_ALPHA surfaces.
            let coverage = mask[src_idx].max(mask[src_idx + 1]).max(mask[src_idx + 2]);
            if coverage == 0 {
                continue;
            }
            let dst_idx = ((start_y + row) as usize * frame_width as usize + (start_x + col) as usize) * 4;
            if let Some(pixel) = dst.get_mut(dst_idx..dst_idx + 4) {
                let cov = u16::from(coverage);
                let inv = 255u16 - cov;
                pixel[0] = ((u16::from(text_color[0]) * cov + u16::from(bg_color[0]) * inv) / 255) as u8;
                pixel[1] = ((u16::from(text_color[1]) * cov + u16::from(bg_color[1]) * inv) / 255) as u8;
                pixel[2] = ((u16::from(text_color[2]) * cov + u16::from(bg_color[2]) * inv) / 255) as u8;
                pixel[3] = 0xFF;
            }
        }
    }
}

fn present_target(
    hwnd: HWND,
    request: &OverlayTargetRequest,
    default_label: &str,
    font: &OwnedFont,
) -> OverlayResult<()> {
    let raw_dc = unsafe { GetDC(None) };
    if raw_dc.is_invalid() {
        return Err(failure(
            "OPERATION_FAILED",
            "GetDC failed while rendering the overlay.",
        ));
    }
    let screen_dc = ScreenDc(raw_dc);
    let mut surface = MemorySurface::new(screen_dc.0, request.width, request.height)?;
    let label = request.label.as_deref().unwrap_or(default_label);
    let desired_pill_width =
        (label.encode_utf16().count() as u32).saturating_mul(9).saturating_add(PILL_PADDING_X * 2 + 12);
    let pill = render_overlay_chrome(
        surface.pixels_mut(),
        request,
        !label.is_empty(),
        desired_pill_width,
    );
    if let Some(pill) = pill {
        let palette = request.theme.palette();
        draw_pill_text(
            screen_dc.0,
            &mut surface,
            request.width,
            pill,
            label,
            font,
            palette.pill_text,
            palette.pill_bg,
        );
    }
    let pt_dst = POINT {
        x: request.left,
        y: request.top,
    };
    let size = SIZE {
        cx: request.width as i32,
        cy: request.height as i32,
    };
    let pt_src = POINT { x: 0, y: 0 };
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    unsafe {
        UpdateLayeredWindow(
            hwnd,
            Some(screen_dc.0),
            Some(&pt_dst),
            Some(&size),
            Some(surface.dc),
            Some(&pt_src),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        )
    }
    .map_err(|_| failure("OPERATION_FAILED", "UpdateLayeredWindow failed for overlay."))?;
    unsafe {
        SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            request.left,
            request.top,
            request.width as i32,
            request.height as i32,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )
    }
    .map_err(|_| failure("OPERATION_FAILED", "SetWindowPos failed for overlay."))?;
    Ok(())
}

enum Command {
    Show(OverlayTargetRequest, SyncSender<OverlayResult<()>>),
    Hide(SyncSender<()>),
    Close(SyncSender<()>),
}

pub(crate) struct WindowsOverlay {
    hwnd: usize,
    sender: Option<Sender<Command>>,
    worker: Option<JoinHandle<()>>,
}

impl WindowsOverlay {
    pub fn new(default_label: String) -> OverlayResult<Self> {
        let (tx, rx) = mpsc::channel::<Command>();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<OverlayResult<usize>>(1);
        let worker = thread::Builder::new()
            .name("dsh-overlay-ui".to_owned())
            .spawn(move || {
                let _dpi = DpiAwarenessGuard::enter();
                let mut msg = MSG::default();
                let _queue = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };
                let seq = CLASS_SEQ.fetch_add(1, Ordering::Relaxed);
                let class_name = wide_null(&format!(
                    "DshOverlay_{}_{}",
                    unsafe { GetCurrentProcessId() },
                    seq
                ));
                let title = wide_null(&default_label);
                let hwnd = match create_overlay_window(&class_name, &title) {
                    Ok(hwnd) => hwnd,
                    Err(error) => {
                        let _gone = ready_tx.send(Err(error));
                        return;
                    }
                };
                let font = create_ui_font();
                if ready_tx.send(Ok(hwnd.0 as usize)).is_err() {
                    destroy_overlay_window(hwnd, &class_name);
                    return;
                }
                let mut closed = false;
                while !closed && unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
                    if msg.message == WM_OVERLAY_WAKE {
                        while let Ok(command) = rx.try_recv() {
                            match command {
                                Command::Show(request, reply) => {
                                    let _gone = reply.send(present_target(
                                        hwnd,
                                        &request,
                                        &default_label,
                                        &font,
                                    ));
                                }
                                Command::Hide(reply) => {
                                    let _hidden = unsafe { ShowWindow(hwnd, SW_HIDE) };
                                    let _gone = reply.send(());
                                }
                                Command::Close(reply) => {
                                    closed = true;
                                    destroy_overlay_window(hwnd, &class_name);
                                    let _gone = reply.send(());
                                    break;
                                }
                            }
                        }
                        continue;
                    }
                    let _translated = unsafe { TranslateMessage(&msg) };
                    let _dispatched = unsafe { DispatchMessageW(&msg) };
                }
                if !closed {
                    destroy_overlay_window(hwnd, &class_name);
                }
            })
            .map_err(|_| failure("UNAVAILABLE", "Could not start the overlay UI thread."))?;
        match ready_rx.recv() {
            Ok(Ok(hwnd)) => Ok(Self {
                hwnd,
                sender: Some(tx),
                worker: Some(worker),
            }),
            Ok(Err(error)) => {
                let _joined = worker.join();
                Err(error)
            }
            Err(_) => {
                let _joined = worker.join();
                Err(failure(
                    "UNAVAILABLE",
                    "The overlay UI thread exited during startup.",
                ))
            }
        }
    }

    pub fn show_target(&self, request: OverlayTargetRequest) -> OverlayResult<()> {
        let Some(sender) = &self.sender else {
            return Err(failure("DISPOSED", "Overlay session is closed."));
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        sender
            .send(Command::Show(request, reply_tx))
            .map_err(|_| failure("OPERATION_FAILED", "Overlay UI thread is unavailable."))?;
        let hwnd = HWND(self.hwnd as *mut c_void);
        if unsafe { PostMessageW(Some(hwnd), WM_OVERLAY_WAKE, WPARAM(0), LPARAM(0)) }.is_err() {
            return Err(failure(
                "OPERATION_FAILED",
                "Failed to wake the overlay UI thread.",
            ));
        }
        match reply_rx.recv_timeout(OVERLAY_REPLY_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err(failure("OPERATION_FAILED", "Overlay UI thread timed out."))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(failure("OPERATION_FAILED", "Overlay UI thread exited."))
            }
        }
    }

    pub fn hide(&self) -> OverlayResult<()> {
        let Some(sender) = &self.sender else {
            return Err(failure("DISPOSED", "Overlay session is closed."));
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        sender
            .send(Command::Hide(reply_tx))
            .map_err(|_| failure("OPERATION_FAILED", "Overlay UI thread is unavailable."))?;
        let hwnd = HWND(self.hwnd as *mut c_void);
        if unsafe { PostMessageW(Some(hwnd), WM_OVERLAY_WAKE, WPARAM(0), LPARAM(0)) }.is_err() {
            return Err(failure(
                "OPERATION_FAILED",
                "Failed to wake the overlay UI thread.",
            ));
        }
        match reply_rx.recv_timeout(OVERLAY_REPLY_TIMEOUT) {
            Ok(()) => Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err(failure("OPERATION_FAILED", "Overlay UI thread timed out."))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(failure("OPERATION_FAILED", "Overlay UI thread exited."))
            }
        }
    }

    pub fn close(&mut self) {
        if let Some(sender) = self.sender.take() {
            let (reply_tx, reply_rx) = mpsc::sync_channel(1);
            if sender.send(Command::Close(reply_tx)).is_ok() {
                let hwnd = HWND(self.hwnd as *mut c_void);
                if unsafe { PostMessageW(Some(hwnd), WM_OVERLAY_WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
                {
                    let _ack = reply_rx.recv_timeout(OVERLAY_REPLY_TIMEOUT);
                }
            }
        }
        if let Some(worker) = self.worker.take() {
            let _joined = worker.join();
        }
    }
}

impl Drop for WindowsOverlay {
    fn drop(&mut self) {
        self.close();
    }
}
