//! N-API exports for UIPI inspection, Tier-2 message posting, and kill-switch-coupled Tier-3 input.

use napi_derive::napi;

use crate::input::{
    self, InputFailure, InputResult, KeyComboOptions, PointerClickOptions, PointerDragOptions,
    PointerScrollOptions, PostClickOptions, TypeTextOptions,
};

#[napi(object)]
pub struct InputReply {
    pub completed: bool,
    pub delivery_guarantee: Option<String>,
    pub error: Option<InputFailure>,
}

impl InputReply {
    fn ok(delivery_guarantee: Option<&str>) -> Self {
        Self {
            completed: true,
            delivery_guarantee: delivery_guarantee.map(str::to_owned),
            error: None,
        }
    }

    fn from_result(result: InputResult<()>, delivery_guarantee: Option<&str>) -> Self {
        match result {
            Ok(()) => Self::ok(delivery_guarantee),
            Err(error) => Self {
                completed: false,
                delivery_guarantee: None,
                error: Some(error),
            },
        }
    }
}

/// Inspects a process's mandatory integrity level using `PROCESS_QUERY_LIMITED_INFORMATION`.
#[napi]
pub fn query_integrity_level(process_id: f64) -> String {
    let Ok(pid) = input::validate_process_id(process_id) else {
        return "unknown".to_owned();
    };
    #[cfg(windows)]
    {
        crate::input_windows::query_integrity_level(pid)
            .as_str()
            .to_owned()
    }
    #[cfg(not(windows))]
    {
        drop(pid);
        "unknown".to_owned()
    }
}

/// Signals any active Tier-3 `SendInput` operation in this process to abort cleanly.
#[napi]
pub fn interrupt_input() {
    #[cfg(windows)]
    {
        crate::input_windows::interrupt_input();
    }
}

/// Posts a bounded Tier-2 Win32 mouse click without calling `SetForegroundWindow`.
#[napi]
pub fn post_click(options: PostClickOptions) -> InputReply {
    let request = match input::validate_post_click(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(
            crate::input_windows::post_click(request),
            Some("best_effort_win32_message"),
        )
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}

/// Dispatches a foreground `SendInput` click guarded by the physical kill-switch hooks.
#[napi]
pub fn pointer_click(options: PointerClickOptions) -> InputReply {
    let request = match input::validate_pointer_click(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(crate::input_windows::pointer_click(request), None)
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}

/// Dispatches a foreground `SendInput` drag guarded by the physical kill-switch hooks.
#[napi]
pub fn pointer_drag(options: PointerDragOptions) -> InputReply {
    let request = match input::validate_pointer_drag(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(crate::input_windows::pointer_drag(request), None)
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}

/// Dispatches a foreground `SendInput` scroll guarded by the physical kill-switch hooks.
#[napi]
pub fn pointer_scroll(options: PointerScrollOptions) -> InputReply {
    let request = match input::validate_pointer_scroll(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(crate::input_windows::pointer_scroll(request), None)
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}

/// Dispatches a foreground `SendInput` key combination guarded by the physical kill-switch hooks.
#[napi]
pub fn key_combo(options: KeyComboOptions) -> InputReply {
    let request = match input::validate_key_combo(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(crate::input_windows::key_combo(request), None)
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}

/// Types Unicode text via `KEYEVENTF_UNICODE`, checking the physical kill-switch between characters.
#[napi]
pub fn type_text(options: TypeTextOptions) -> InputReply {
    let request = match input::validate_type_text(&options) {
        Ok(request) => request,
        Err(error) => return InputReply::from_result(Err(error), None),
    };
    #[cfg(windows)]
    {
        InputReply::from_result(crate::input_windows::type_text(request), None)
    }
    #[cfg(not(windows))]
    {
        drop(request);
        InputReply::from_result(
            Err(input::failure(
                "UNSUPPORTED_PLATFORM",
                "Controlled Windows input requires Windows x64 or arm64.",
            )),
            None,
        )
    }
}
