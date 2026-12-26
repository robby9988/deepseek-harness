//! Process-owned Windows UI Automation and single-window capture.

mod capture;
mod core;
mod notifications;
#[cfg(not(test))]
mod notifications_binding;
#[cfg(windows)]
mod notifications_windows;
mod ocr;
#[cfg(windows)]
mod package_identity;
#[cfg(not(test))]
pub use notifications_binding::{NativeNotificationSession, notifications_access};
mod types;

#[cfg(not(test))]
mod binding;
#[cfg(not(test))]
mod capture_binding;
#[cfg(windows)]
mod capture_windows;
#[cfg(not(test))]
mod ocr_binding;
#[cfg(windows)]
mod ocr_windows;
#[cfg(windows)]
mod windows;
mod burst;
mod input;
#[cfg(not(test))]
mod input_binding;
#[cfg(windows)]
mod input_windows;
mod overlay;
#[cfg(not(test))]
mod overlay_binding;
#[cfg(windows)]
mod overlay_windows;
mod ptt;
#[cfg(not(test))]
mod ptt_binding;
#[cfg(windows)]
mod ptt_windows;
mod som;

#[cfg(not(test))]
pub use binding::UiaSession;
#[cfg(not(test))]
pub use capture_binding::{capture_burst, capture_supported, capture_window};
#[cfg(not(test))]
pub use input_binding::{
    interrupt_input, key_combo, pointer_click, pointer_drag, pointer_scroll, post_click,
    query_integrity_level, type_text,
};
#[cfg(not(test))]
pub use ocr_binding::{ocr_supported, ocr_window};
#[cfg(not(test))]
pub use overlay_binding::{OverlaySession, overlay_supported};
#[cfg(not(test))]
pub use ptt_binding::{poll_ptt_events, ptt_supported, start_ptt_hook, stop_ptt_hook};
pub use types::*;

// napi-rs registers the module; this explicit Node-API hook fixes its ABI floor.
#[cfg(not(test))]
#[unsafe(no_mangle)]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    8
}

#[cfg(test)]
mod burst_tests;
#[cfg(test)]
mod capture_tests;
#[cfg(test)]
mod input_tests;
#[cfg(test)]
mod overlay_tests;
#[cfg(test)]
mod ptt_tests;
#[cfg(test)]
mod som_tests;
#[cfg(test)]
mod tests;
