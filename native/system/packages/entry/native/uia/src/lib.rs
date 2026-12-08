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

#[cfg(not(test))]
pub use binding::UiaSession;
#[cfg(not(test))]
pub use capture_binding::{capture_supported, capture_window};
#[cfg(not(test))]
pub use ocr_binding::{ocr_supported, ocr_window};
pub use types::*;

// napi-rs registers the module; this explicit Node-API hook fixes its ABI floor.
#[cfg(not(test))]
#[unsafe(no_mangle)]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    8
}

#[cfg(test)]
mod capture_tests;
#[cfg(test)]
mod tests;
