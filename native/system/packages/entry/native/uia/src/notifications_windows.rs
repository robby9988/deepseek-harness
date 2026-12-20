//! A persistent WinRT subscription on one MTA. Callbacks enqueue ids, never invoke JavaScript.
use crate::notifications::{self, NotificationEvent, NotificationOptions};
use crate::package_identity::has_package_identity;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::Duration;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::Management::{
    UserNotificationListener, UserNotificationListenerAccessStatus,
};
use windows::UI::Notifications::{
    KnownNotificationBindings, UserNotificationChangedEventArgs, UserNotificationChangedKind,
};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};

struct Apartment;
impl Apartment {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

pub(crate) fn access() -> String {
    if !has_package_identity() {
        return "unavailable".into();
    }
    let Ok(_apartment) = Apartment::new() else {
        return "unavailable".into();
    };
    let Ok(listener) = UserNotificationListener::Current() else {
        return "unavailable".into();
    };
    match listener.GetAccessStatus() {
        Ok(UserNotificationListenerAccessStatus::Allowed) => "allowed",
        Ok(UserNotificationListenerAccessStatus::Denied) => "denied",
        Ok(UserNotificationListenerAccessStatus::Unspecified) => "unspecified",
        _ => "unavailable",
    }
    .into()
}

pub(crate) struct WindowsNotifications {
    listener: UserNotificationListener,
    token: Option<i64>,
    receiver: mpsc::Receiver<u32>,
    overflow: Arc<AtomicBool>,
    options: NotificationOptions,
    _apartment: Apartment,
}

impl WindowsNotifications {
    pub(crate) fn new(options: NotificationOptions) -> Result<Self, String> {
        if !has_package_identity() {
            return Err("Notifications require package identity.".into());
        }
        let apartment =
            Apartment::new().map_err(|_| "Cannot initialize notification apartment.")?;
        let listener = UserNotificationListener::Current()
            .map_err(|_| "Notification listener unavailable.")?;
        if listener
            .GetAccessStatus()
            .map_err(|_| "Cannot query notification permission.")?
            != UserNotificationListenerAccessStatus::Allowed
        {
            return Err("Notification permission has not been granted by the user.".into());
        }
        let (sender, receiver) = mpsc::sync_channel(options.max_queued as usize);
        let overflow = Arc::new(AtomicBool::new(false));
        let failed = Arc::clone(&overflow);
        let handler =
            TypedEventHandler::<UserNotificationListener, UserNotificationChangedEventArgs>::new(
                move |_, args| {
                    let Some(args) = args.as_ref() else {
                        failed.store(true, Ordering::Release);
                        return Ok(());
                    };
                    let result = (|| {
                        if args.ChangeKind()? == UserNotificationChangedKind::Added {
                            if sender.try_send(args.UserNotificationId()?).is_err() {
                                failed.store(true, Ordering::Release);
                            }
                        }
                        Ok::<(), windows::core::Error>(())
                    })();
                    if result.is_err() {
                        failed.store(true, Ordering::Release);
                    }
                    Ok(())
                },
            );
        let token = listener
            .NotificationChanged(&handler)
            .map_err(|_| "Cannot subscribe to Windows notifications; check package capability.")?;
        Ok(Self {
            listener,
            token: Some(token),
            receiver,
            overflow,
            options,
            _apartment: apartment,
        })
    }

    pub(crate) fn next(&self, wait_ms: u32) -> String {
        if !matches!(
            self.listener.GetAccessStatus(),
            Ok(UserNotificationListenerAccessStatus::Allowed)
        ) {
            return notifications::error("ACCESS_DENIED", "Notification access was revoked.");
        }
        if self.overflow.load(Ordering::Acquire) {
            return notifications::error(
                "RESULT_LIMIT",
                "Notification queue overflowed or the native callback failed; restart the listener.",
            );
        }
        let received = self
            .receiver
            .recv_timeout(Duration::from_millis(u64::from(wait_ms)));
        if self.overflow.load(Ordering::Acquire) {
            return notifications::error(
                "RESULT_LIMIT",
                "Notification queue overflowed; restart the listener.",
            );
        }
        if !matches!(
            self.listener.GetAccessStatus(),
            Ok(UserNotificationListenerAccessStatus::Allowed)
        ) {
            return notifications::error("ACCESS_DENIED", "Notification access was revoked.");
        }
        let id = match received {
            Ok(id) => id,
            Err(mpsc::RecvTimeoutError::Timeout) => return r#"{"status":"timeout"}"#.into(),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return notifications::error(
                    "WORKER_FAILED",
                    "Notification callbacks disconnected.",
                );
            }
        };
        let notification = match self.listener.GetNotification(id) {
            Ok(notification) => notification,
            Err(error) if error.code().0 as u32 == 0x80070490 => {
                return r#"{"status":"removed"}"#.into();
            }
            Err(_) => {
                return notifications::error(
                    "OPERATION_FAILED",
                    "Could not read the added notification.",
                );
            }
        };
        let event = (|| {
            let app = notification.AppInfo()?;
            let app_id = app.AppUserModelId()?.to_string();
            let app_name = app.DisplayInfo()?.DisplayName()?.to_string();
            let created_at = notification.CreationTime()?.UniversalTime.to_string();
            let binding = notification
                .Notification()?
                .Visual()?
                .GetBinding(&KnownNotificationBindings::ToastGeneric()?)?;
            let mut text = String::new();
            let mut truncated = false;
            let mut remaining = self.options.max_text_chars as usize;
            for element in binding.GetTextElements()? {
                if !text.is_empty() {
                    if remaining == 0 {
                        truncated = true;
                        break;
                    }
                    text.push('\n');
                    remaining -= 1;
                }
                let (part, cut) = notifications::truncate(&element.Text()?.to_string(), remaining);
                remaining -= part.encode_utf16().count();
                text.push_str(&part);
                if cut {
                    truncated = true;
                    break;
                }
            }
            let (app_name, name_cut) = notifications::truncate(&app_name, 512);
            Ok::<NotificationEvent, windows::core::Error>(NotificationEvent {
                id,
                app_id,
                app_name,
                created_at,
                text,
                truncated: truncated || name_cut,
            })
        })();
        match event {
            Ok(event) if event.app_id.encode_utf16().count() > 512 => notifications::error(
                "RESULT_LIMIT",
                "Notification app identity exceeds its bound; identities are never truncated.",
            ),
            Ok(event) => notifications::event_json(event, self.options.max_result_bytes),
            Err(_) => notifications::error(
                "OPERATION_FAILED",
                "Could not decode the notification's app or text metadata.",
            ),
        }
    }

    pub(crate) fn close(&mut self) -> Result<(), String> {
        if let Some(token) = self.token.take() {
            self.listener
                .RemoveNotificationChanged(token)
                .map_err(|_| "Could not remove the notification subscription.")?;
        }
        Ok(())
    }
}
impl Drop for WindowsNotifications {
    fn drop(&mut self) {
        let _process_exit_fallback = self.close();
    }
}
