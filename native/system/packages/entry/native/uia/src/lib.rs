//! Process-owned UI Automation: DTOs cross threads; COM references never do.

mod core;
mod types;

#[cfg(not(test))]
mod binding;
#[cfg(windows)]
mod windows;

#[cfg(not(test))]
pub use binding::UiaSession;
pub use types::*;

// napi-rs registers the module; this explicit Node-API hook fixes its ABI floor.
#[cfg(not(test))]
#[unsafe(no_mangle)]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    8
}

#[cfg(test)]
mod tests;
