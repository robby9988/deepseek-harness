//! N-API exports for the Windows physical Right Alt / Right Ctrl push-to-talk keyboard hook.

use napi_derive::napi;

use crate::ptt::{PttEvent, PttKey};

#[napi(object)]
pub struct StartPttHookOptions {
    pub key: String,
}

#[napi(object)]
pub struct PttReply {
    pub ok: bool,
    pub error: Option<String>,
}

#[napi(object)]
pub struct PttEventRecord {
    pub kind: String,
    pub key: String,
    pub timestamp_ms: f64,
    pub duration_ms: Option<f64>,
    pub reason: Option<String>,
}

#[cfg(windows)]
fn to_record(event: PttEvent) -> PttEventRecord {
    match event {
        PttEvent::Down { key, timestamp_ms } => PttEventRecord {
            kind: "down".to_owned(),
            key: key.as_str().to_owned(),
            timestamp_ms: timestamp_ms as f64,
            duration_ms: None,
            reason: None,
        },
        PttEvent::Up {
            key,
            timestamp_ms,
            duration_ms,
        } => PttEventRecord {
            kind: "up".to_owned(),
            key: key.as_str().to_owned(),
            timestamp_ms: timestamp_ms as f64,
            duration_ms: Some(duration_ms as f64),
            reason: None,
        },
        PttEvent::Cancelled {
            key,
            timestamp_ms,
            reason,
        } => PttEventRecord {
            kind: "cancelled".to_owned(),
            key: key.as_str().to_owned(),
            timestamp_ms: timestamp_ms as f64,
            duration_ms: None,
            reason: Some(reason.as_str().to_owned()),
        },
    }
}

/// Returns whether the native physical push-to-talk keyboard hook is supported on this host.
#[napi]
pub fn ptt_supported() -> bool {
    cfg!(windows)
}

/// Starts or replaces the global physical push-to-talk keyboard hook for `options.key`.
#[napi]
pub fn start_ptt_hook(options: StartPttHookOptions) -> PttReply {
    let key = match PttKey::parse(&options.key) {
        Ok(key) => key,
        Err(message) => {
            return PttReply {
                ok: false,
                error: Some(message),
            };
        }
    };
    #[cfg(windows)]
    {
        match crate::ptt_windows::start_ptt_hook(key) {
            Ok(()) => PttReply {
                ok: true,
                error: None,
            },
            Err(message) => PttReply {
                ok: false,
                error: Some(message),
            },
        }
    }
    #[cfg(not(windows))]
    {
        drop(key);
        PttReply {
            ok: false,
            error: Some("Push-to-talk keyboard hook requires Windows.".to_owned()),
        }
    }
}

/// Drains queued physical push-to-talk events in FIFO order.
#[napi]
pub fn poll_ptt_events() -> Vec<PttEventRecord> {
    #[cfg(windows)]
    {
        crate::ptt_windows::poll_ptt_events()
            .into_iter()
            .map(to_record)
            .collect()
    }
    #[cfg(not(windows))]
    {
        let _unused = std::marker::PhantomData::<(PttEvent, PttKey)>;
        Vec::new()
    }
}

/// Stops the global physical push-to-talk keyboard hook and discards pending events.
#[napi]
pub fn stop_ptt_hook() {
    #[cfg(windows)]
    {
        crate::ptt_windows::stop_ptt_hook();
    }
}
