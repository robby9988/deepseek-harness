//! Synchronous helper-facing exports. Only plain requests cross the MTA channel.

use napi::{Error, Result, Status};
use napi_derive::napi;
use std::sync::mpsc::{self, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use crate::core::{
    Action, WindowOp, parse_scroll_direction, parse_scroll_step, parse_window_op, validate_session,
};
use crate::types::*;

enum Request {
    Snapshot(SnapshotOptions, SyncSender<SnapshotReply>),
    Action(String, String, Action, SyncSender<ActionReply>),
    Window(String, WindowOp, SyncSender<ActionReply>),
    Close,
}

#[napi]
pub struct UiaSession {
    sender: Option<SyncSender<Request>>,
    worker: Option<JoinHandle<()>>,
}

fn infrastructure(message: &str) -> Error {
    Error::new(Status::GenericFailure, message.to_owned())
}

#[napi]
impl UiaSession {
    #[napi(constructor)]
    pub fn new(session_id: String, options: SessionOptions) -> Result<Self> {
        validate_session(&session_id, &options).map_err(|error| infrastructure(&error.message))?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let (ready, started) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("dsh-uia-mta".to_owned())
            .spawn(move || {
                #[cfg(windows)]
                {
                    let desktop = match crate::windows::WindowsDesktop::new(&options) {
                        Ok(desktop) => desktop,
                        Err(error) => {
                            let _receiver_gone = ready.send(Err(error.message));
                            return;
                        }
                    };
                    let mut state =
                        crate::core::State::new(desktop, session_id, options.snapshot_ttl_ms);
                    if ready.send(Ok(())).is_err() {
                        return;
                    }
                    while let Ok(request) = receiver.recv() {
                        match request {
                            Request::Snapshot(options, reply) => {
                                let _caller_gone =
                                    reply.send(state.snapshot(options, Instant::now()).into());
                            }
                            Request::Action(snapshot, element, action, reply) => {
                                let _caller_gone = reply.send(
                                    state
                                        .action(&snapshot, &element, action, Instant::now())
                                        .into(),
                                );
                            }
                            Request::Window(snapshot, op, reply) => {
                                let _caller_gone = reply.send(
                                    state.window_action(&snapshot, op, Instant::now()).into(),
                                );
                            }
                            Request::Close => break,
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    drop((receiver, session_id, options));
                    let _receiver_gone = ready.send(Err(
                        "Windows UI Automation requires a Windows process.".to_owned(),
                    ));
                }
            })
            .map_err(|_| infrastructure("Unable to start the UI Automation MTA thread."))?;
        match started.recv() {
            Ok(Ok(())) => Ok(Self {
                sender: Some(sender),
                worker: Some(worker),
            }),
            result => {
                drop(sender);
                let _already_failed = worker.join();
                let message = match result {
                    Ok(Err(message)) => message,
                    _ => "The UI Automation MTA thread exited during startup.".to_owned(),
                };
                Err(infrastructure(&message))
            }
        }
    }

    #[napi]
    pub fn snapshot(&self, options: SnapshotOptions) -> SnapshotReply {
        let Some(sender) = &self.sender else {
            return Err(failure(
                "UIA_DISPOSED",
                "The UI Automation session is closed.",
            ))
            .into();
        };
        let (reply, response) = mpsc::sync_channel(1);
        if sender.send(Request::Snapshot(options, reply)).is_err() {
            return Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread is unavailable.",
            ))
            .into();
        }
        response.recv().unwrap_or_else(|_| {
            Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread exited during snapshot acquisition.",
            ))
            .into()
        })
    }

    #[napi]
    pub fn invoke(&self, snapshot_id: String, element_id: String) -> ActionReply {
        self.action(snapshot_id, element_id, Action::Invoke)
    }

    #[napi]
    pub fn set_value(&self, snapshot_id: String, element_id: String, value: String) -> ActionReply {
        self.action(snapshot_id, element_id, Action::SetValue(value))
    }

    #[napi]
    pub fn toggle(&self, snapshot_id: String, element_id: String) -> ActionReply {
        self.action(snapshot_id, element_id, Action::Toggle)
    }

    #[napi]
    pub fn select(&self, snapshot_id: String, element_id: String) -> ActionReply {
        self.action(snapshot_id, element_id, Action::Select)
    }

    #[napi]
    pub fn expand_collapse(
        &self,
        snapshot_id: String,
        element_id: String,
        expand: bool,
    ) -> ActionReply {
        self.action(snapshot_id, element_id, Action::ExpandCollapse(expand))
    }

    #[napi]
    pub fn scroll(
        &self,
        snapshot_id: String,
        element_id: String,
        direction: String,
        amount: String,
    ) -> ActionReply {
        let action = match parse_scroll_direction(&direction)
            .and_then(|direction| Ok((direction, parse_scroll_step(&amount)?)))
        {
            Ok((direction, amount)) => Action::Scroll(direction, amount),
            Err(error) => return Err(error).into(),
        };
        self.action(snapshot_id, element_id, action)
    }

    #[napi]
    pub fn window_op(&self, snapshot_id: String, op: String) -> ActionReply {
        let op = match parse_window_op(&op) {
            Ok(op) => op,
            Err(error) => return Err(error).into(),
        };
        let Some(sender) = &self.sender else {
            return Err(failure(
                "UIA_DISPOSED",
                "The UI Automation session is closed.",
            ))
            .into();
        };
        let (reply, response) = mpsc::sync_channel(1);
        if sender
            .send(Request::Window(snapshot_id, op, reply))
            .is_err()
        {
            return Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread is unavailable.",
            ))
            .into();
        }
        response.recv().unwrap_or_else(|_| {
            Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread exited after a window action was dispatched.",
            ))
            .into()
        })
    }

    #[napi]
    pub fn close(&mut self) -> Result<()> {
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            worker.join().map_err(|_| {
                infrastructure("The UI Automation MTA thread failed during shutdown.")
            })?;
        }
        Ok(())
    }
}

impl UiaSession {
    fn action(&self, snapshot: String, element: String, action: Action) -> ActionReply {
        let Some(sender) = &self.sender else {
            return Err(failure(
                "UIA_DISPOSED",
                "The UI Automation session is closed.",
            ))
            .into();
        };
        let (reply, response) = mpsc::sync_channel(1);
        if sender
            .send(Request::Action(snapshot, element, action, reply))
            .is_err()
        {
            return Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread is unavailable.",
            ))
            .into();
        }
        response.recv().unwrap_or_else(|_| {
            Err(failure(
                "UIA_WORKER_FAILED",
                "The UI Automation MTA thread exited after an action was dispatched.",
            ))
            .into()
        })
    }
}

impl Drop for UiaSession {
    fn drop(&mut self) {
        if let Some(sender) = self.sender.take() {
            // Explicit close joins; GC only asks the process-owned worker to stop.
            let _already_stopping = sender.try_send(Request::Close);
        }
    }
}
