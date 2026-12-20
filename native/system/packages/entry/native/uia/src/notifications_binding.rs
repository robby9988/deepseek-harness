//! Isolated synchronous notification owner. Explicit close waits for native unsubscription.
use crate::notifications;
use napi::{Error, Result, Status};
use napi_derive::napi;
use std::sync::mpsc::{self, SyncSender};
use std::thread::JoinHandle;

enum Request {
    Next(u32, SyncSender<String>),
    Close(SyncSender<std::result::Result<(), String>>),
}
fn failure(message: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, message.into())
}

/// Inspect permission without prompting; only the application's UI may request OS consent.
#[napi]
pub fn notifications_access() -> String {
    #[cfg(windows)]
    {
        std::thread::spawn(crate::notifications_windows::access)
            .join()
            .unwrap_or_else(|_| "unavailable".into())
    }
    #[cfg(not(windows))]
    {
        "unavailable".into()
    }
}

#[napi]
pub struct NativeNotificationSession {
    sender: Option<SyncSender<Request>>,
    worker: Option<JoinHandle<()>>,
}

#[napi]
impl NativeNotificationSession {
    #[napi(constructor)]
    pub fn new(options_json: String) -> Result<Self> {
        let options = notifications::parse_options(&options_json).map_err(failure)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let (ready, started) = mpsc::sync_channel(1);
        let worker = std::thread::Builder::new()
            .name("dsh-notifications-mta".into())
            .spawn(move || {
                #[cfg(windows)]
                {
                    let mut owner =
                        match crate::notifications_windows::WindowsNotifications::new(options) {
                            Ok(owner) => owner,
                            Err(error) => {
                                let _receiver_gone = ready.send(Err(error));
                                return;
                            }
                        };
                    if ready.send(Ok(())).is_err() {
                        return;
                    }
                    while let Ok(request) = receiver.recv() {
                        match request {
                            Request::Next(wait, response) => {
                                let _receiver_gone = response.send(owner.next(wait));
                            }
                            Request::Close(response) => {
                                let _receiver_gone = response.send(owner.close());
                                break;
                            }
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    drop((options, receiver));
                    let _receiver_gone =
                        ready.send(Err("Windows notifications require Windows.".to_owned()));
                }
            })
            .map_err(|_| failure("Cannot start notification thread."))?;
        match started.recv() {
            Ok(Ok(())) => Ok(Self {
                sender: Some(sender),
                worker: Some(worker),
            }),
            result => {
                drop(sender);
                let _already_failed = worker.join();
                Err(failure(match result {
                    Ok(Err(error)) => error,
                    _ => "Notification thread failed during startup.".into(),
                }))
            }
        }
    }

    #[napi]
    pub fn next(&self, wait_ms: f64) -> String {
        if !wait_ms.is_finite() || wait_ms.fract() != 0.0 || !(1.0..=30_000.0).contains(&wait_ms) {
            return notifications::error(
                "INVALID_ARGUMENT",
                "Notification wait must be 1..30000 milliseconds.",
            );
        }
        let Some(sender) = &self.sender else {
            return notifications::error("DISPOSED", "Notification session is closed.");
        };
        let (response, result) = mpsc::sync_channel(1);
        if sender
            .send(Request::Next(wait_ms as u32, response))
            .is_err()
        {
            return notifications::error("WORKER_FAILED", "Notification thread is unavailable.");
        }
        result.recv().unwrap_or_else(|_| {
            notifications::error("WORKER_FAILED", "Notification thread exited during a wait.")
        })
    }

    #[napi]
    pub fn close(&mut self) -> Result<()> {
        let mut outcome = Ok(());
        if let Some(sender) = self.sender.take() {
            let (response, result) = mpsc::sync_channel(1);
            outcome = if sender.send(Request::Close(response)).is_err() {
                Err(failure("Notification thread is unavailable during close."))
            } else {
                match result.recv() {
                    Ok(outcome) => outcome.map_err(failure),
                    Err(_) => Err(failure("Notification close response was lost.")),
                }
            };
        }
        if let Some(worker) = self.worker.take() {
            worker
                .join()
                .map_err(|_| failure("Notification thread failed during shutdown."))?;
        }
        outcome
    }
}
impl Drop for NativeNotificationSession {
    fn drop(&mut self) {
        let _process_exit_fallback = self.close();
    }
}
