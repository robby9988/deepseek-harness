//! Values exchanged with the helper. Native failures have a separate machine code.

#[cfg(not(test))]
use napi_derive::napi;
use serde::Serialize;

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct SessionOptions {
    pub connection_timeout_ms: u32,
    pub transaction_timeout_ms: u32,
    pub snapshot_ttl_ms: u32,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct SnapshotOptions {
    pub window_handle: Option<String>,
    pub max_nodes: u32,
    pub max_scan_nodes: u32,
    pub max_depth: u32,
    pub max_text_chars: u32,
    pub max_result_bytes: u32,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Serialize)]
pub struct UiaFailure {
    pub code: String,
    pub message: String,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct UiaBounds {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaNode {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub name: String,
    pub automation_id: String,
    pub class_name: String,
    pub control_type: u32,
    pub enabled: bool,
    pub offscreen: bool,
    pub password: bool,
    pub bounds: UiaBounds,
    pub patterns: Vec<String>,
    /// Comma-separated pattern state tokens; always empty for password controls.
    pub state: String,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaSnapshot {
    pub snapshot_id: String,
    pub window_handle: String,
    pub process_id: u32,
    pub nodes: Vec<UiaNode>,
    pub truncated: bool,
    pub reasons: Vec<String>,
    /// Physical bounding rectangle of the top-level window element.
    pub window_bounds: UiaBounds,
    /// Window-relative pixel rectangles of every password control, clamped to the window bounds.
    pub sensitive_rects: Vec<UiaBounds>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Serialize)]
pub struct SnapshotReply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<UiaSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<UiaFailure>,
}

impl From<Result<UiaSnapshot, UiaFailure>> for SnapshotReply {
    fn from(result: Result<UiaSnapshot, UiaFailure>) -> Self {
        match result {
            Ok(value) => Self {
                value: Some(value),
                error: None,
            },
            Err(error) => Self {
                value: None,
                error: Some(error),
            },
        }
    }
}

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Serialize)]
pub struct ActionReply {
    pub completed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<UiaFailure>,
}

impl From<Result<(), UiaFailure>> for ActionReply {
    fn from(result: Result<(), UiaFailure>) -> Self {
        match result {
            Ok(()) => Self {
                completed: true,
                error: None,
            },
            Err(error) => Self {
                completed: false,
                error: Some(error),
            },
        }
    }
}

pub(crate) type NativeResult<T> = Result<T, UiaFailure>;

pub(crate) fn failure(code: &str, message: impl Into<String>) -> UiaFailure {
    UiaFailure {
        code: code.to_owned(),
        message: message.into(),
    }
}
