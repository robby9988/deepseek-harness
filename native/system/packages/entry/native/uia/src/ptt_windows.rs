//! Win32 `WH_KEYBOARD_LL` hook thread for physical Right Alt / Right Ctrl push-to-talk capture.

use std::cell::RefCell;
use std::ptr;
use std::sync::{Mutex, OnceLock, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LCONTROL};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, HHOOK, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, LLKHF_INJECTED, MSG,
    PM_NOREMOVE, PeekMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx,
    WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_QUIT, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use crate::input::LLKHF_INJECTED_FLAG;
use crate::ptt::{LLKHF_EXTENDED_FLAG, PttEvent, PttEventQueue, PttKey, PttState};

struct PttRuntime {
    state: PttState,
    started: Instant,
    target: PttKey,
    hook: HHOOK,
}

thread_local! {
    static PTT_RUNTIME: RefCell<Option<PttRuntime>> = const { RefCell::new(None) };
}

fn event_queue() -> &'static Mutex<PttEventQueue> {
    static QUEUE: OnceLock<Mutex<PttEventQueue>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(PttEventQueue::new()))
}

struct PttHookGuard {
    thread_id: u32,
    worker: Option<JoinHandle<()>>,
}

impl PttHookGuard {
    fn start(target: PttKey) -> Result<Self, String> {
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("dsh-ptt-hook".to_owned())
            .spawn(move || {
                let mut msg = MSG::default();
                // Create this thread's message queue before publishing its ID for WM_QUIT teardown.
                let _queue = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };
                let thread_id = unsafe { GetCurrentThreadId() };
                let hook = match unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(ptt_hook_proc), None, 0) } {
                    Ok(hook) => hook,
                    Err(error) => {
                        let _gone = ready_tx.send(Err(format!(
                            "Failed to install WH_KEYBOARD_LL push-to-talk hook: {error}"
                        )));
                        return;
                    }
                };
                PTT_RUNTIME.with(|slot| {
                    *slot.borrow_mut() = Some(PttRuntime {
                        state: PttState::new(target),
                        started: Instant::now(),
                        target,
                        hook,
                    });
                });
                if ready_tx.send(Ok(thread_id)).is_ok() {
                    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {}
                }
                PTT_RUNTIME.with(|slot| {
                    if let Some(runtime) = slot.borrow_mut().take() {
                        let _unhooked = unsafe { UnhookWindowsHookEx(runtime.hook) };
                    }
                });
            })
            .map_err(|error| format!("Could not start push-to-talk hook thread: {error}"))?;
        match ready_rx.recv() {
            Ok(Ok(thread_id)) => Ok(Self {
                thread_id,
                worker: Some(worker),
            }),
            Ok(Err(message)) => {
                let _joined = worker.join();
                Err(message)
            }
            Err(_) => {
                let _joined = worker.join();
                Err("The push-to-talk hook thread exited during startup.".to_owned())
            }
        }
    }
}

impl Drop for PttHookGuard {
    fn drop(&mut self) {
        let _posted = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(worker) = self.worker.take() {
            let _joined = worker.join();
        }
    }
}

fn active_hook() -> &'static Mutex<Option<PttHookGuard>> {
    static HOOK: OnceLock<Mutex<Option<PttHookGuard>>> = OnceLock::new();
    HOOK.get_or_init(|| Mutex::new(None))
}

unsafe extern "system" fn ptt_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if code >= 0 && lparam.0 != 0 {
            let info = unsafe { ptr::read_unaligned(lparam.0 as *const KBDLLHOOKSTRUCT) };
            debug_assert_eq!(LLKHF_INJECTED.0, LLKHF_INJECTED_FLAG);
            debug_assert_eq!(LLKHF_EXTENDED.0, LLKHF_EXTENDED_FLAG);
            let msg = wparam.0 as u32;
            let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
            if is_down || is_up {
                let decision = PTT_RUNTIME.with(|slot| {
                    let Ok(mut guard) = slot.try_borrow_mut() else {
                        return None;
                    };
                    let runtime = guard.as_mut()?;
                    // Reconcile Left Control state against live OS state when RightAlt starts from idle so missed
                    // key-ups across lock-screen/UAC transitions never leave PTT stuck disabled, and live AltGr is honored.
                    if is_down
                        && runtime.target == PttKey::RightAlt
                        && runtime.state.is_idle()
                        && runtime.state.matches_target(info.vkCode, info.flags.0)
                    {
                        let lctrl_live = unsafe { GetAsyncKeyState(i32::from(VK_LCONTROL.0)) } < 0;
                        runtime.state.set_lcontrol_down(lctrl_live);
                        if lctrl_live {
                            return None;
                        }
                    }
                    let now_ms =
                        u64::try_from(runtime.started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    Some(
                        runtime
                            .state
                            .on_key(info.vkCode, info.flags.0, is_down, now_ms),
                    )
                });
                if let Some(decision) = decision {
                    if let Some(event) = decision.event {
                        if let Ok(mut queue) = event_queue().lock() {
                            queue.push(event);
                        }
                    }
                    if decision.suppress {
                        return LRESULT(1);
                    }
                }
            }
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }));
    outcome.unwrap_or(LRESULT(0))
}

/// Starts or restarts the process-owned physical push-to-talk keyboard hook for `key`.
pub(crate) fn start_ptt_hook(key: PttKey) -> Result<(), String> {
    let mut active = active_hook()
        .lock()
        .map_err(|_| "Push-to-talk hook state lock is poisoned.".to_owned())?;
    drop(active.take());
    if let Ok(mut queue) = event_queue().lock() {
        queue.clear();
    }
    let guard = PttHookGuard::start(key)?;
    *active = Some(guard);
    Ok(())
}

/// Drains queued push-to-talk events in FIFO order without blocking on hook input.
pub(crate) fn poll_ptt_events() -> Vec<PttEvent> {
    let mut out = Vec::new();
    if let Ok(mut queue) = event_queue().lock() {
        queue.drain(&mut out);
    }
    out
}

/// Uninstalls the active push-to-talk keyboard hook and clears any unread events.
pub(crate) fn stop_ptt_hook() {
    if let Ok(mut active) = active_hook().lock() {
        drop(active.take());
    }
    if let Ok(mut queue) = event_queue().lock() {
        queue.clear();
    }
}
