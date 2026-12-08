//! User-launched packaged CoreWindow application. This executable never reads notifications.
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod app {
    use windows::ApplicationModel::Core::{
        CoreApplication, CoreApplicationView, IFrameworkView, IFrameworkView_Impl,
        IFrameworkViewSource, IFrameworkViewSource_Impl,
    };
    use windows::Foundation::TypedEventHandler;
    use windows::Globalization::ApplicationLanguages;
    use windows::UI::Core::{
        CoreDispatcher, CoreDispatcherPriority, CoreProcessEventsOption, CoreWindow,
        DispatchedHandler,
    };
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    use windows::UI::Popups::{MessageDialog, UICommand};
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
    use windows::core::{HSTRING, Ref, Result, implement};

    #[derive(Clone, Copy)]
    struct Copy {
        title: &'static str,
        explanation: &'static str,
        proceed: &'static str,
        cancel: &'static str,
        allowed: &'static str,
        denied: &'static str,
        unspecified: &'static str,
        failed: &'static str,
    }

    const EN: Copy = Copy {
        title: "Windows notification access",
        explanation: "Windows can allow DeepSeek Harness to read notifications from all apps. The configured app allowlist controls which notices enter your selected session. Notification text is untrusted input; sending messages still requires the ordinary approval flow. Continue to the Windows permission prompt?",
        proceed: "Continue",
        cancel: "Cancel",
        allowed: "Windows granted notification access. Restart DeepSeek Harness after enabling the notification connector and selecting its allowed apps and destination session. You can revoke access in Windows Settings at any time.",
        denied: "Windows denied notification access. To change this decision, use Windows Settings > Privacy & security > Notifications. The connector remains disabled until access is allowed.",
        unspecified: "Notification access was not granted. You can reopen this application to request access later.",
        failed: "Windows could not complete the permission request. Check that this application was activated from the signed identity package and that the package declares userNotificationListener. No notifications were read.",
    };
    const ZH: Copy = Copy {
        title: "Windows 通知访问权限",
        explanation: "Windows 可允许 DeepSeek Harness 读取所有应用的通知。连接器配置的应用白名单决定哪些通知进入指定会话。通知文本作为不可信输入处理，发送消息仍需经过常规审批流程。是否继续打开 Windows 权限提示？",
        proceed: "继续",
        cancel: "取消",
        allowed: "Windows 已授予通知访问权限。启用通知连接器并配置允许的应用和目标会话后，请重启 DeepSeek Harness。可随时在 Windows 设置中撤销权限。",
        denied: "Windows 已拒绝通知访问。若要更改决定，请前往 Windows 设置 > 隐私和安全性 > 通知。授予权限前，连接器保持停用。",
        unspecified: "尚未授予通知访问权限。可稍后重新打开本应用申请权限。",
        failed: "Windows 无法完成权限申请。请确认本应用通过已签名的身份包启动，且包清单声明了 userNotificationListener。本次操作没有读取任何通知。",
    };

    fn copy() -> Copy {
        match ApplicationLanguages::Languages().and_then(|languages| languages.GetAt(0)) {
            Ok(language)
                if language
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .starts_with("zh") =>
            {
                ZH
            }
            _ => EN,
        }
    }

    fn exit() {
        let _application_already_closing = CoreApplication::Exit();
    }

    fn dispatch(dispatcher: &CoreDispatcher, action: impl Fn() -> Result<()> + Send + 'static) {
        let handler = DispatchedHandler::new(move || {
            if action().is_err() {
                exit();
            }
            Ok(())
        });
        if dispatcher
            .RunAsync(CoreDispatcherPriority::Normal, &handler)
            .is_err()
        {
            exit();
        }
    }

    fn show_result(message: &'static str, title: &'static str) -> Result<()> {
        let dialog =
            MessageDialog::CreateWithTitle(&HSTRING::from(message), &HSTRING::from(title))?;
        dialog.ShowAsync()?.when(|_dismissed_or_closed| exit())
    }

    fn request_access(strings: Copy) -> Result<()> {
        let dispatcher = CoreWindow::GetForCurrentThread()?.Dispatcher()?;
        let operation = match UserNotificationListener::Current()
            .and_then(|listener| listener.RequestAccessAsync())
        {
            Ok(operation) => operation,
            Err(_request_failed) => return show_result(strings.failed, strings.title),
        };
        operation.when(move |result| {
            let message = match result {
                Ok(UserNotificationListenerAccessStatus::Allowed) => strings.allowed,
                Ok(UserNotificationListenerAccessStatus::Denied) => strings.denied,
                Ok(UserNotificationListenerAccessStatus::Unspecified) => strings.unspecified,
                _ => strings.failed,
            };
            dispatch(&dispatcher, move || show_result(message, strings.title));
        })
    }

    fn explain() -> Result<()> {
        let strings = copy();
        let dispatcher = CoreWindow::GetForCurrentThread()?.Dispatcher()?;
        let dialog = MessageDialog::CreateWithTitle(
            &HSTRING::from(strings.explanation),
            &HSTRING::from(strings.title),
        )?;
        dialog
            .Commands()?
            .Append(&UICommand::Create(&HSTRING::from(strings.proceed))?)?;
        dialog
            .Commands()?
            .Append(&UICommand::Create(&HSTRING::from(strings.cancel))?)?;
        dialog.SetDefaultCommandIndex(1)?;
        dialog.SetCancelCommandIndex(1)?;
        dialog.ShowAsync()?.when(move |result| {
            let proceed = result
                .and_then(|command| command.Label())
                .is_ok_and(|label| label == strings.proceed);
            if proceed {
                dispatch(&dispatcher, move || request_access(strings));
            } else {
                exit();
            }
        })
    }

    #[implement(IFrameworkViewSource, IFrameworkView)]
    struct ConsentApp;

    impl IFrameworkViewSource_Impl for ConsentApp_Impl {
        fn CreateView(&self) -> Result<IFrameworkView> {
            Ok(ConsentApp.into())
        }
    }

    impl IFrameworkView_Impl for ConsentApp_Impl {
        fn Initialize(&self, view: Ref<CoreApplicationView>) -> Result<()> {
            view.ok()?.Activated(&TypedEventHandler::new(|_, _| {
                CoreWindow::GetForCurrentThread()?.Activate()
            }))?;
            Ok(())
        }
        fn SetWindow(&self, _window: Ref<CoreWindow>) -> Result<()> {
            Ok(())
        }
        fn Load(&self, _entry_point: &HSTRING) -> Result<()> {
            Ok(())
        }
        fn Run(&self) -> Result<()> {
            let window = CoreWindow::GetForCurrentThread()?;
            window.Activate()?;
            explain()?;
            window
                .Dispatcher()?
                .ProcessEvents(CoreProcessEventsOption::ProcessUntilQuit)
        }
        fn Uninitialize(&self) -> Result<()> {
            Ok(())
        }
    }

    pub fn run() -> Result<()> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        let result = CoreApplication::Run(&IFrameworkViewSource::from(ConsentApp));
        unsafe {
            RoUninitialize();
        }
        result
    }
}

fn main() {
    #[cfg(windows)]
    if app::run().is_err() {
        std::process::exit(1);
    }
    #[cfg(not(windows))]
    {
        eprintln!("The notification permission application requires Windows package activation.");
        std::process::exit(1);
    }
}
