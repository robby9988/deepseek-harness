//! Win32 UIPI inspection, Tier-2 message posting, Tier-3 SendInput, and physical kill-switch hooks.

use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, LPARAM, LRESULT,
    POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
    TOKEN_QUERY, TokenIntegrityLevel,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow,
    SetThreadDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CallNextHookEx, ChildWindowFromPointEx, GA_ROOT,
    GetAncestor, GetClassNameW, GetForegroundWindow, GetMessageW, GetSystemMetrics, GetWindowRect,
    GetWindowThreadProcessId, HHOOK, IsIconic, IsWindow, IsWindowVisible, KBDLLHOOKSTRUCT,
    LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE,
    PeekMessageW, PostMessageW, PostThreadMessageW, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SetForegroundWindow, SetWindowsHookExW,
    UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SYSKEYDOWN,
};

use crate::input::{
    InputResult, IntegrityLevel, KeyComboRequest, KeySpec, KillSwitchConfig, KillSwitchState,
    LLKHF_INJECTED_FLAG, LLMHF_INJECTED_FLAG, MouseButton, PointerClickRequest, PointerDragRequest,
    PointerScrollRequest, PostClickRequest, RidQuery, ScrollDirection, TypeTextRequest, check_uipi,
    class_allowed, failure, integrity_level_from_rid, interpolate_point, lparam_xy,
    physical_to_logical, virtual_desktop_abs,
};

const MAX_TOKEN_INFO_BYTES: usize = 65_536;
const WHEEL_DELTA: i32 = 120;
const FOCUS_SETTLE_TRIES: u32 = 10;
const FOCUS_SETTLE_MS: u64 = 15;
const SLEEP_SLICE_MS: u64 = 10;
const MK_LBUTTON_FLAG: usize = 0x0001;
const MK_RBUTTON_FLAG: usize = 0x0002;

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _closed = unsafe { CloseHandle(self.0) };
        }
    }
}

/// Switches the current thread to per-monitor-v2 DPI awareness while held so Win32 coordinates are physical pixels.
struct DpiAwarenessGuard {
    previous: DPI_AWARENESS_CONTEXT,
    physical_active: bool,
}

impl DpiAwarenessGuard {
    fn enter() -> Self {
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        Self {
            previous,
            physical_active: !previous.is_invalid(),
        }
    }
}

impl Drop for DpiAwarenessGuard {
    fn drop(&mut self) {
        if self.physical_active {
            let _restored = unsafe { SetThreadDpiAwarenessContext(self.previous) };
        }
    }
}

/// Queries the target process mandatory integrity RID using `PROCESS_QUERY_LIMITED_INFORMATION`.
fn query_rid(process_id: u32) -> RidQuery {
    let process = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) } {
        Ok(handle) => OwnedHandle(handle),
        Err(error) => {
            return if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
                RidQuery::AccessDenied
            } else {
                RidQuery::Unavailable
            };
        }
    };
    let mut token = HANDLE::default();
    if let Err(error) = unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut token) } {
        return if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
            RidQuery::AccessDenied
        } else {
            RidQuery::Unavailable
        };
    }
    let token = OwnedHandle(token);
    let mut needed = 0u32;
    let probe = unsafe { GetTokenInformation(token.0, TokenIntegrityLevel, None, 0, &mut needed) };
    match probe {
        Ok(()) => return RidQuery::Unavailable,
        Err(error) if error.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
        Err(error) => {
            return if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
                RidQuery::AccessDenied
            } else {
                RidQuery::Unavailable
            };
        }
    }
    if needed == 0 || (needed as usize) > MAX_TOKEN_INFO_BYTES {
        return RidQuery::Unavailable;
    }
    let mut buffer = vec![0u8; needed as usize];
    if let Err(error) = unsafe {
        GetTokenInformation(
            token.0,
            TokenIntegrityLevel,
            Some(buffer.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    } {
        return if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
            RidQuery::AccessDenied
        } else {
            RidQuery::Unavailable
        };
    }
    if (needed as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
        return RidQuery::Unavailable;
    }
    let label = unsafe { ptr::read_unaligned(buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()) };
    let sid = label.Label.Sid;
    if sid.0.is_null() {
        return RidQuery::Unavailable;
    }
    let count_ptr = unsafe { GetSidSubAuthorityCount(sid) };
    if count_ptr.is_null() {
        return RidQuery::Unavailable;
    }
    let count = unsafe { *count_ptr };
    if count == 0 {
        return RidQuery::Unavailable;
    }
    let rid_ptr = unsafe { GetSidSubAuthority(sid, u32::from(count - 1)) };
    if rid_ptr.is_null() {
        return RidQuery::Unavailable;
    }
    RidQuery::Known(unsafe { *rid_ptr })
}

/// Returns the target process's named mandatory integrity level, or `Unknown` if inaccessible.
pub(crate) fn query_integrity_level(process_id: u32) -> IntegrityLevel {
    match query_rid(process_id) {
        RidQuery::Known(rid) => integrity_level_from_rid(rid),
        RidQuery::AccessDenied | RidQuery::Unavailable => IntegrityLevel::Unknown,
    }
}

/// Runs the early and post-window-check fail-closed UIPI verification.
fn precheck_uipi_early(process_id: u32) -> InputResult<(RidQuery, RidQuery)> {
    let self_rid = query_rid(unsafe { GetCurrentProcessId() });
    let target_rid = query_rid(process_id);
    if matches!(target_rid, RidQuery::AccessDenied)
        || matches!((self_rid, target_rid), (RidQuery::Known(s), RidQuery::Known(t)) if t > s)
        || !matches!(self_rid, RidQuery::Known(_))
    {
        check_uipi(self_rid, target_rid)?;
    }
    Ok((self_rid, target_rid))
}

fn validate_target_window(handle: usize, process_id: u32) -> InputResult<(HWND, HWND)> {
    let window = HWND(handle as *mut c_void);
    let mut actual_pid = 0u32;
    if !unsafe { IsWindow(Some(window)) }.as_bool()
        || unsafe { GetWindowThreadProcessId(window, Some(&mut actual_pid)) } == 0
        || actual_pid != process_id
    {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window no longer belongs to the expected process.",
        ));
    }
    let root = unsafe { GetAncestor(window, GA_ROOT) };
    let root = if root.is_invalid() { window } else { root };
    if !unsafe { IsWindowVisible(window) }.as_bool() || unsafe { IsIconic(root) }.as_bool() {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window is hidden or minimized.",
        ));
    }
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            root,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    }
    .map_err(|_| failure("WINDOW_UNAVAILABLE", "Failed to query window cloaking state."))?;
    if cloaked != 0 {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window is not visible on this desktop.",
        ));
    }
    Ok((window, root))
}

fn window_class_name(window: HWND) -> InputResult<String> {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(window, &mut buffer) };
    if length <= 0 {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "Failed to read the target window class name.",
        ));
    }
    Ok(String::from_utf16_lossy(&buffer[..length as usize]))
}

fn window_rect_physical(window: HWND, dpi_active: bool) -> InputResult<(RECT, u32)> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(window, &mut rect) }
        .map_err(|_| failure("WINDOW_UNAVAILABLE", "Failed to read the target window bounds."))?;
    let dpi = unsafe { GetDpiForWindow(window) };
    let dpi = if dpi == 0 { 96 } else { dpi };
    if dpi_active {
        Ok((rect, dpi))
    } else {
        Ok((
            RECT {
                left: crate::windows::physical(rect.left, dpi),
                top: crate::windows::physical(rect.top, dpi),
                right: crate::windows::physical(rect.right, dpi),
                bottom: crate::windows::physical(rect.bottom, dpi),
            },
            dpi,
        ))
    }
}

fn screen_point_for_window(
    window: HWND,
    rel_x: i32,
    rel_y: i32,
    dpi_active: bool,
) -> InputResult<(i32, i32, u32)> {
    let (rect, dpi) = window_rect_physical(window, dpi_active)?;
    let width = rect.right.saturating_sub(rect.left);
    let height = rect.bottom.saturating_sub(rect.top);
    if width <= 0 || height <= 0 {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The target window has no visible bounds.",
        ));
    }
    if rel_x >= width || rel_y >= height {
        return Err(failure(
            "INVALID_ARGUMENT",
            "Target coordinates lie outside the target window bounds.",
        ));
    }
    Ok((
        rect.left.saturating_add(rel_x),
        rect.top.saturating_add(rel_y),
        dpi,
    ))
}

fn resolve_post_target(
    window: HWND,
    process_id: u32,
    screen_pt: POINT,
) -> InputResult<(HWND, POINT)> {
    let mut target = window;
    let mut client_pt = screen_pt;
    if !unsafe { ScreenToClient(target, &mut client_pt) }.as_bool() {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "Failed to map screen coordinates into window client space.",
        ));
    }
    // Descend into child controls (such as Win32 BUTTONs) owned by the same process.
    for _ in 0..16 {
        let child = unsafe {
            ChildWindowFromPointEx(
                target,
                client_pt,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED,
            )
        };
        if child.is_invalid() || child == target {
            break;
        }
        let mut child_pid = 0u32;
        if unsafe { GetWindowThreadProcessId(child, Some(&mut child_pid)) } == 0
            || child_pid != process_id
        {
            break;
        }
        let mut next_pt = screen_pt;
        if !unsafe { ScreenToClient(child, &mut next_pt) }.as_bool() {
            break;
        }
        target = child;
        client_pt = next_pt;
    }
    Ok((target, client_pt))
}

/// Posts a bounded Tier-2 Win32 mouse click without activating or focusing the target window.
pub(crate) fn post_click(request: PostClickRequest) -> InputResult<()> {
    let (self_rid, target_rid) = precheck_uipi_early(request.process_id)?;
    let dpi_guard = DpiAwarenessGuard::enter();
    let (window, _root) = validate_target_window(request.handle, request.process_id)?;
    check_uipi(self_rid, target_rid)?;
    if let Some(allowed) = &request.allowed_window_classes {
        let class_name = window_class_name(window)?;
        if !class_allowed(&class_name, allowed) {
            return Err(failure(
                "UNSUPPORTED_TARGET",
                format!("Window class '{class_name}' is not in allowedWindowClasses."),
            ));
        }
    }
    let (phys_x, phys_y, dpi) =
        screen_point_for_window(window, request.x, request.y, dpi_guard.physical_active)?;
    let screen_pt = if dpi_guard.physical_active {
        POINT {
            x: phys_x,
            y: phys_y,
        }
    } else {
        POINT {
            x: physical_to_logical(phys_x, dpi),
            y: physical_to_logical(phys_y, dpi),
        }
    };
    let (target, client_pt) = resolve_post_target(window, request.process_id, screen_pt)?;
    let lparam = LPARAM(lparam_xy(client_pt.x, client_pt.y));
    let (down_msg, up_msg, down_wparam) = match request.button {
        MouseButton::Left => (WM_LBUTTONDOWN, WM_LBUTTONUP, WPARAM(MK_LBUTTON_FLAG)),
        MouseButton::Right => (WM_RBUTTONDOWN, WM_RBUTTONUP, WPARAM(MK_RBUTTON_FLAG)),
        MouseButton::Middle => {
            return Err(failure(
                "INVALID_ARGUMENT",
                "postClick supports left or right buttons only.",
            ));
        }
    };
    unsafe { PostMessageW(Some(target), down_msg, down_wparam, lparam) }
        .map_err(|_| failure("OPERATION_FAILED", "PostMessageW mouse-down failed."))?;
    unsafe { PostMessageW(Some(target), up_msg, WPARAM(0), lparam) }
        .map_err(|_| failure("OPERATION_FAILED", "PostMessageW mouse-up failed."))?;
    Ok(())
}

// --- Process-local active abort registry for interruptInput() ---

fn active_aborts() -> &'static Mutex<Vec<Arc<AtomicBool>>> {
    static ACTIVE: OnceLock<Mutex<Vec<Arc<AtomicBool>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(Vec::new()))
}

struct AbortRegistration(Arc<AtomicBool>);

impl AbortRegistration {
    fn register() -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut list) = active_aborts().lock() {
            list.push(Arc::clone(&flag));
        }
        Self(flag)
    }

    fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.0)
    }

    fn is_aborted(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

impl Drop for AbortRegistration {
    fn drop(&mut self) {
        if let Ok(mut list) = active_aborts().lock() {
            list.retain(|entry| !Arc::ptr_eq(entry, &self.0));
        }
    }
}

/// Signals every in-flight Tier-3 input sequence in this process to release held inputs and abort.
pub(crate) fn interrupt_input() {
    if let Ok(list) = active_aborts().lock() {
        for flag in list.iter() {
            flag.store(true, Ordering::Release);
        }
    }
}

// --- Low-level physical kill-switch hook thread ---

struct HookRuntime {
    state: KillSwitchState,
    aborted: Arc<AtomicBool>,
    started: Instant,
    mouse_hook: HHOOK,
    keyboard_hook: HHOOK,
}

thread_local! {
    static HOOK_RUNTIME: RefCell<Option<HookRuntime>> = const { RefCell::new(None) };
}

unsafe extern "system" fn mouse_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if code >= 0 && lparam.0 != 0 {
            let info = unsafe { ptr::read_unaligned(lparam.0 as *const MSLLHOOKSTRUCT) };
            debug_assert_eq!(LLMHF_INJECTED, LLMHF_INJECTED_FLAG);
            let _ignored = HOOK_RUNTIME.with(|slot| {
                if let Ok(mut guard) = slot.try_borrow_mut() {
                    if let Some(runtime) = guard.as_mut() {
                        if runtime.state.on_mouse(info.flags, info.pt.x, info.pt.y) {
                            runtime.aborted.store(true, Ordering::Release);
                        }
                    }
                }
            });
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }));
    outcome.unwrap_or(LRESULT(0))
}

unsafe extern "system" fn keyboard_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if code >= 0 && lparam.0 != 0 {
            let info = unsafe { ptr::read_unaligned(lparam.0 as *const KBDLLHOOKSTRUCT) };
            debug_assert_eq!(LLKHF_INJECTED.0, LLKHF_INJECTED_FLAG);
            let msg = wparam.0 as u32;
            let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            let _ignored = HOOK_RUNTIME.with(|slot| {
                if let Ok(mut guard) = slot.try_borrow_mut() {
                    if let Some(runtime) = guard.as_mut() {
                        let now_ms =
                            u64::try_from(runtime.started.elapsed().as_millis()).unwrap_or(u64::MAX);
                        if runtime
                            .state
                            .on_keyboard(info.flags.0, info.vkCode, is_down, now_ms)
                        {
                            runtime.aborted.store(true, Ordering::Release);
                        }
                    }
                }
            });
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }));
    outcome.unwrap_or(LRESULT(0))
}

struct KillSwitchGuard {
    thread_id: u32,
    worker: Option<JoinHandle<()>>,
}

impl KillSwitchGuard {
    fn start(config: KillSwitchConfig, aborted: Arc<AtomicBool>) -> InputResult<Self> {
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("dsh-input-hook".to_owned())
            .spawn(move || {
                let mut msg = MSG::default();
                // Create this thread's message queue before publishing its ID for WM_QUIT teardown.
                let _queue = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };
                let thread_id = unsafe { GetCurrentThreadId() };
                let mouse_hook = match unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), None, 0) } {
                    Ok(hook) => hook,
                    Err(_) => {
                        let _gone = ready_tx.send(Err("Failed to install WH_MOUSE_LL kill-switch hook."));
                        return;
                    }
                };
                let keyboard_hook = match unsafe {
                    SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), None, 0)
                } {
                    Ok(hook) => hook,
                    Err(_) => {
                        let _unhooked = unsafe { UnhookWindowsHookEx(mouse_hook) };
                        let _gone =
                            ready_tx.send(Err("Failed to install WH_KEYBOARD_LL kill-switch hook."));
                        return;
                    }
                };
                HOOK_RUNTIME.with(|slot| {
                    *slot.borrow_mut() = Some(HookRuntime {
                        state: KillSwitchState::new(config),
                        aborted,
                        started: Instant::now(),
                        mouse_hook,
                        keyboard_hook,
                    });
                });
                if ready_tx.send(Ok(thread_id)).is_ok() {
                    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {}
                }
                HOOK_RUNTIME.with(|slot| {
                    if let Some(runtime) = slot.borrow_mut().take() {
                        let _unhooked_mouse = unsafe { UnhookWindowsHookEx(runtime.mouse_hook) };
                        let _unhooked_kb = unsafe { UnhookWindowsHookEx(runtime.keyboard_hook) };
                    }
                });
            })
            .map_err(|_| failure("OPERATION_FAILED", "Could not start the input kill-switch thread."))?;
        match ready_rx.recv() {
            Ok(Ok(thread_id)) => Ok(Self {
                thread_id,
                worker: Some(worker),
            }),
            Ok(Err(message)) => {
                let _joined = worker.join();
                Err(failure("OPERATION_FAILED", message))
            }
            Err(_) => {
                let _joined = worker.join();
                Err(failure(
                    "OPERATION_FAILED",
                    "The input kill-switch thread exited during startup.",
                ))
            }
        }
    }
}

impl Drop for KillSwitchGuard {
    fn drop(&mut self) {
        let _posted = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(worker) = self.worker.take() {
            let _joined = worker.join();
        }
    }
}

// --- Tier-3 SendInput helpers ---

fn interrupted() -> crate::input::InputFailure {
    failure(
        "INTERRUPTED_BY_USER",
        "Input sequence was interrupted by physical user input or interruptInput().",
    )
}

fn ensure_not_aborted(abort: &AbortRegistration) -> InputResult<()> {
    if abort.is_aborted() {
        Err(interrupted())
    } else {
        Ok(())
    }
}

fn send_inputs(inputs: &[INPUT]) -> InputResult<()> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        return Err(failure(
            "OPERATION_FAILED",
            "SendInput dispatched fewer events than requested.",
        ));
    }
    Ok(())
}

fn mouse_move_input(phys_x: i32, phys_y: i32) -> InputResult<INPUT> {
    let vx = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let vy = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let vw = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let vh = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    let (dx, dy) = virtual_desktop_abs(phys_x, phys_y, vx, vy, vw, vh)?;
    Ok(INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    })
}

fn mouse_button_input(button: MouseButton, down: bool) -> INPUT {
    let dw_flags = match (button, down) {
        (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
        (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
        (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
        (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
        (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
        (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
    };
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: dw_flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn vk_input(spec: KeySpec, key_up: bool) -> INPUT {
    let mut flags = if spec.extended {
        KEYEVENTF_EXTENDEDKEY
    } else {
        Default::default()
    };
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(spec.vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn unicode_input(unit: u16, key_up: bool) -> INPUT {
    let flags = if key_up {
        KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
    } else {
        KEYEVENTF_UNICODE
    };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn activate_foreground(root: HWND, abort: &AbortRegistration) -> InputResult<()> {
    let _requested = unsafe { SetForegroundWindow(root) };
    for _ in 0..FOCUS_SETTLE_TRIES {
        ensure_not_aborted(abort)?;
        if unsafe { GetForegroundWindow() } == root {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(FOCUS_SETTLE_MS));
    }
    Err(failure(
        "OPERATION_FAILED",
        "Could not bring the target window to the foreground before sending input.",
    ))
}

fn sleep_abortable(total_ms: u32, abort: &AbortRegistration) -> InputResult<()> {
    let mut remaining = u64::from(total_ms);
    while remaining > 0 {
        ensure_not_aborted(abort)?;
        let slice = remaining.min(SLEEP_SLICE_MS);
        thread::sleep(Duration::from_millis(slice));
        remaining -= slice;
    }
    ensure_not_aborted(abort)
}

fn prepare_tier3(
    handle: usize,
    process_id: u32,
    kill_switch: KillSwitchConfig,
) -> InputResult<(DpiAwarenessGuard, HWND, AbortRegistration, KillSwitchGuard)> {
    let (self_rid, target_rid) = precheck_uipi_early(process_id)?;
    let dpi_guard = DpiAwarenessGuard::enter();
    let (window, root) = validate_target_window(handle, process_id)?;
    check_uipi(self_rid, target_rid)?;
    let abort = AbortRegistration::register();
    let hooks = KillSwitchGuard::start(kill_switch, abort.flag())?;
    activate_foreground(root, &abort)?;
    Ok((dpi_guard, window, abort, hooks))
}

pub(crate) fn pointer_click(request: PointerClickRequest) -> InputResult<()> {
    let (dpi_guard, window, abort, _hooks) =
        prepare_tier3(request.handle, request.process_id, request.kill_switch)?;
    let (phys_x, phys_y, _dpi) =
        screen_point_for_window(window, request.x, request.y, dpi_guard.physical_active)?;
    ensure_not_aborted(&abort)?;
    send_inputs(&[mouse_move_input(phys_x, phys_y)?])?;
    for _ in 0..request.click_count {
        ensure_not_aborted(&abort)?;
        send_inputs(&[mouse_button_input(request.button, true)])?;
        let up = send_inputs(&[mouse_button_input(request.button, false)]);
        if abort.is_aborted() {
            return Err(interrupted());
        }
        up?;
    }
    Ok(())
}

pub(crate) fn pointer_drag(request: PointerDragRequest) -> InputResult<()> {
    let (dpi_guard, window, abort, _hooks) =
        prepare_tier3(request.handle, request.process_id, request.kill_switch)?;
    let (from_x, from_y, _dpi) =
        screen_point_for_window(window, request.from_x, request.from_y, dpi_guard.physical_active)?;
    let (to_x, to_y, _dpi) =
        screen_point_for_window(window, request.to_x, request.to_y, dpi_guard.physical_active)?;
    ensure_not_aborted(&abort)?;
    send_inputs(&[mouse_move_input(from_x, from_y)?])?;
    ensure_not_aborted(&abort)?;
    send_inputs(&[mouse_button_input(request.button, true)])?;
    let mut drag_result = Ok(());
    for step in 1..=request.steps {
        if abort.is_aborted() {
            drag_result = Err(interrupted());
            break;
        }
        let (x, y) = interpolate_point((from_x, from_y), (to_x, to_y), step, request.steps);
        if let Err(error) = mouse_move_input(x, y).and_then(|input| send_inputs(&[input])) {
            drag_result = Err(error);
            break;
        }
        if let Err(error) = sleep_abortable(8, &abort) {
            drag_result = Err(error);
            break;
        }
    }
    // Always release the held mouse button even when aborted or when a step fails.
    let release = send_inputs(&[mouse_button_input(request.button, false)]);
    drag_result?;
    if abort.is_aborted() {
        return Err(interrupted());
    }
    release
}

pub(crate) fn pointer_scroll(request: PointerScrollRequest) -> InputResult<()> {
    let (dpi_guard, window, abort, _hooks) =
        prepare_tier3(request.handle, request.process_id, request.kill_switch)?;
    let (phys_x, phys_y, _dpi) =
        screen_point_for_window(window, request.x, request.y, dpi_guard.physical_active)?;
    ensure_not_aborted(&abort)?;
    send_inputs(&[mouse_move_input(phys_x, phys_y)?])?;
    let (flags, sign) = match request.direction {
        ScrollDirection::Up => (MOUSEEVENTF_WHEEL, 1i32),
        ScrollDirection::Down => (MOUSEEVENTF_WHEEL, -1i32),
        ScrollDirection::Right => (MOUSEEVENTF_HWHEEL, 1i32),
        ScrollDirection::Left => (MOUSEEVENTF_HWHEEL, -1i32),
    };
    let delta = (sign * WHEEL_DELTA) as u32;
    for _ in 0..request.amount {
        ensure_not_aborted(&abort)?;
        send_inputs(&[INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }])?;
    }
    Ok(())
}

pub(crate) fn key_combo(request: KeyComboRequest) -> InputResult<()> {
    let (_dpi_guard, _window, abort, _hooks) =
        prepare_tier3(request.handle, request.process_id, request.kill_switch)?;
    let mut pressed = Vec::with_capacity(request.keys.len());
    let mut result = Ok(());
    for spec in &request.keys {
        if abort.is_aborted() {
            result = Err(interrupted());
            break;
        }
        if let Err(error) = send_inputs(&[vk_input(*spec, false)]) {
            result = Err(error);
            break;
        }
        pressed.push(*spec);
    }
    let mut release_error = None;
    for spec in pressed.into_iter().rev() {
        if let Err(error) = send_inputs(&[vk_input(spec, true)]) {
            release_error.get_or_insert(error);
        }
    }
    result?;
    if abort.is_aborted() {
        return Err(interrupted());
    }
    match release_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(crate) fn type_text(request: TypeTextRequest) -> InputResult<()> {
    let (_dpi_guard, _window, abort, _hooks) =
        prepare_tier3(request.handle, request.process_id, request.kill_switch)?;
    for (index, unit) in request.units.iter().enumerate() {
        ensure_not_aborted(&abort)?;
        send_inputs(&[unicode_input(*unit, false), unicode_input(*unit, true)])?;
        if request.step_delay_ms > 0 && index + 1 < request.units.len() {
            sleep_abortable(request.step_delay_ms, &abort)?;
        }
    }
    Ok(())
}
