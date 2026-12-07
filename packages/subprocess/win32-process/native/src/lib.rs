//! Ordinary Windows subprocess ownership. Policy and IPC remain in the Node runner.

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(object)]
pub struct SpawnOptions {
    pub application: Buffer,
    pub command_line: Buffer,
    pub cwd: Buffer,
    pub environment: Buffer,
    pub stdin: i32,
    pub stdout: i32,
    pub stderr: i32,
    pub control: Option<i32>,
}

/// Restore a set of inherited-handle flags, retaining only failed entries for Drop retry.
pub(crate) fn restore_inherited_flags<T: Copy, E>(
    handles: &mut Vec<(T, u32)>,
    mut restore: impl FnMut(T, u32) -> Result<(), E>,
) -> Result<(), E> {
    let mut failed = Vec::new();
    let mut first_error = None;
    for (handle, flags) in handles.iter().copied() {
        if let Err(error) = restore(handle, flags) {
            if first_error.is_none() {
                first_error = Some(error);
            }
            failed.push((handle, flags));
        }
    }
    *handles = failed;
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Clear an owned native handle only after its close operation succeeds.
pub(crate) fn close_owned_handle<E>(
    raw: &mut usize,
    close: impl FnOnce(usize) -> Result<(), E>,
) -> Result<(), E> {
    if *raw == 0 {
        return Ok(());
    }
    close(*raw)?;
    *raw = 0;
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ResumeThreadOutcome {
    Resumed,
    ApiFailure,
    UnexpectedSuspendCount(u32),
}

/// A newly-created CREATE_SUSPENDED thread must report a previous count of exactly one.
pub(crate) fn classify_resume_thread(previous_count: u32) -> ResumeThreadOutcome {
    match previous_count {
        1 => ResumeThreadOutcome::Resumed,
        u32::MAX => ResumeThreadOutcome::ApiFailure,
        other => ResumeThreadOutcome::UnexpectedSuspendCount(other),
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SuspendedRollbackFailure {
    TerminateProcess(u32),
    WaitForSingleObject(u32),
}

impl std::fmt::Display for SuspendedRollbackFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TerminateProcess(code) => write!(formatter, "TerminateProcess failed (Win32 {code})"),
            Self::WaitForSingleObject(code) => write!(formatter, "WaitForSingleObject failed or returned status {code}"),
        }
    }
}

/// Request termination and wait for the process object to become signalled.
/// A failed terminate call is harmless only when the subsequent wait confirms exit.
pub(crate) fn settle_suspended_process(
    terminate: impl FnOnce() -> Result<(), u32>,
    wait: impl FnOnce() -> Result<(), u32>,
) -> Vec<SuspendedRollbackFailure> {
    let terminate_error = terminate().err();
    match wait() {
        Ok(()) => Vec::new(),
        Err(wait_code) => {
            let mut failures = Vec::new();
            if let Some(code) = terminate_error {
                failures.push(SuspendedRollbackFailure::TerminateProcess(code));
            }
            failures.push(SuspendedRollbackFailure::WaitForSingleObject(wait_code));
            failures
        }
    }
}

/// Decode an explicitly terminated UTF-16LE value without Unicode replacement.
fn wide(bytes: &[u8], environment: bool) -> napi::Result<Vec<u16>> {
    if !bytes.len().is_multiple_of(2) {
        return Err(napi::Error::from_reason(
            "native Windows input is not UTF-16LE",
        ));
    }
    let value: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|p| u16::from_le_bytes([p[0], p[1]]))
        .collect();
    if environment {
        if value.len() < 2 || !value.ends_with(&[0, 0]) {
            return Err(napi::Error::from_reason(
                "native Windows environment is not double-NUL terminated",
            ));
        }
    } else if value.len() < 2 || value.last() != Some(&0) || value[..value.len() - 1].contains(&0) {
        return Err(napi::Error::from_reason(
            "native Windows string must be nonempty and NUL terminated",
        ));
    }
    Ok(value)
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(not(windows))]
#[napi]
pub fn probe_job_support() -> napi::Result<()> {
    Err(napi::Error::from_reason(
        "Windows Job support requires Windows",
    ))
}

#[cfg(test)]
mod tests {
    use super::wide;

    #[test]
    fn preserves_utf16_code_units_and_requires_termination() {
        assert_eq!(wide(&[0, 0xd8, 0, 0], false).unwrap(), [0xd800, 0]);
        assert!(wide(&[65, 0], false).is_err());
        assert!(wide(&[65, 0, 0], false).is_err());
        assert!(wide(&[65, 0, 0, 0, 66, 0, 0, 0], false).is_err());
    }

    #[test]
    fn environment_requires_two_terminators() {
        assert_eq!(wide(&[0, 0, 0, 0], true).unwrap(), [0, 0]);
        assert!(wide(&[0, 0], true).is_err());
    }

    #[test]
    fn restores_every_inherited_flag_and_retains_only_failures_for_drop_retry() {
        let mut handles = vec![(10u8, 1u32), (20, 0), (30, 1)];
        let mut calls = Vec::new();
        let first = restore_inherited_flags(&mut handles, |handle, flags| {
            calls.push((handle, flags));
            if handle == 20 || handle == 30 {
                Err(handle)
            } else {
                Ok(())
            }
        });
        assert_eq!(first, Err(20));
        assert_eq!(calls, [(10, 1), (20, 0), (30, 1)]);
        assert_eq!(handles, [(20, 0), (30, 1)]);

        let mut retry_calls = Vec::new();
        let retry = restore_inherited_flags(&mut handles, |handle, flags| {
            retry_calls.push((handle, flags));
            if handle == 30 {
                Err(handle)
            } else {
                Ok(())
            }
        });
        assert_eq!(retry, Err(30));
        assert_eq!(retry_calls, [(20, 0), (30, 1)]);
        assert_eq!(handles, [(30, 1)]);
    }

    #[test]
    fn successful_inheritance_restore_clears_all_owned_flags() {
        let mut handles = vec![(1u8, 0u32), (2, 1)];
        let mut calls = Vec::new();
        assert_eq!(
            restore_inherited_flags(&mut handles, |handle, flags| {
                calls.push((handle, flags));
                Ok::<(), u8>(())
            }),
            Ok(())
        );
        assert_eq!(calls, [(1, 0), (2, 1)]);
        assert!(handles.is_empty());
    }

    #[test]
    fn close_owned_handle_clears_state_only_after_success() {
        let mut raw = 42usize;
        let mut closed = Vec::new();
        assert_eq!(
            close_owned_handle(&mut raw, |handle| {
                closed.push(handle);
                Ok::<(), u8>(())
            }),
            Ok(())
        );
        assert_eq!(closed, [42]);
        assert_eq!(raw, 0);
    }

    #[test]
    fn close_owned_handle_retains_state_after_failure_for_drop_retry() {
        let mut raw = 42usize;
        let mut closed = Vec::new();
        assert_eq!(
            close_owned_handle(&mut raw, |handle| {
                closed.push(handle);
                Err(5u8)
            }),
            Err(5)
        );
        assert_eq!(closed, [42]);
        assert_eq!(raw, 42);
        assert_eq!(
            close_owned_handle(&mut raw, |handle| {
                closed.push(handle);
                Ok::<(), u8>(())
            }),
            Ok(())
        );
        assert_eq!(closed, [42, 42]);
        assert_eq!(raw, 0);
    }

    #[test]
    fn close_owned_handle_does_not_close_an_empty_slot() {
        let mut raw = 0usize;
        let mut called = false;
        assert_eq!(
            close_owned_handle(&mut raw, |_| {
                called = true;
                Ok::<(), u8>(())
            }),
            Ok(())
        );
        assert!(!called);
        assert_eq!(raw, 0);
    }

    #[test]
    fn resume_thread_requires_exactly_one_prior_suspend_count() {
        assert_eq!(classify_resume_thread(1), ResumeThreadOutcome::Resumed);
        assert_eq!(classify_resume_thread(u32::MAX), ResumeThreadOutcome::ApiFailure);
        assert_eq!(classify_resume_thread(0), ResumeThreadOutcome::UnexpectedSuspendCount(0));
        assert_eq!(classify_resume_thread(2), ResumeThreadOutcome::UnexpectedSuspendCount(2));
    }

    #[test]
    fn suspended_rollback_wait_confirms_exit_when_termination_reports_already_exited() {
        let failures = settle_suspended_process(
            || Err(5),
            || Ok(()),
        );
        assert!(failures.is_empty());
    }

    #[test]
    fn suspended_rollback_reports_termination_and_wait_failures() {
        let failures = settle_suspended_process(
            || Err(5),
            || Err(6),
        );
        assert_eq!(
            failures,
            [
                SuspendedRollbackFailure::TerminateProcess(5),
                SuspendedRollbackFailure::WaitForSingleObject(6),
            ]
        );
    }

    #[test]
    fn suspended_rollback_reports_wait_failure_after_successful_termination() {
        let failures = settle_suspended_process(
            || Ok(()),
            || Err(87),
        );
        assert_eq!(
            failures,
            [SuspendedRollbackFailure::WaitForSingleObject(87)]
        );
    }

    #[test]
    fn suspended_rollback_has_no_failure_when_termination_and_wait_succeed() {
        let failures = settle_suspended_process(
            || Ok(()),
            || Ok(()),
        );
        assert!(failures.is_empty());
    }
}
