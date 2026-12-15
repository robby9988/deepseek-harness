//! Win32 handles never cross Node-API; each instance owns one process and Job.

use crate::{
    JobLimits, ResumeThreadOutcome, SpawnOptions, SuspendedRollbackFailure, classify_resume_thread,
    close_owned_handle, settle_suspended_process, wide,
};
use napi_derive::napi;
use std::{
    ffi::c_void,
    mem::{size_of, zeroed},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetHandleInformation, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
        SetHandleInformation, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Storage::FileSystem::{FILE_TYPE_CHAR, FILE_TYPE_PIPE, GetFileType},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_CPU_RATE_CONTROL_ENABLE,
            JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
            JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_CPU_RATE_CONTROL_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
            JobObjectCpuRateControlInformation, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        },
        LibraryLoader::{GetModuleHandleW, GetProcAddress},
        Threading::{
            CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, GetExitCodeProcess,
            PROCESS_INFORMATION, ResumeThread, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES,
            STARTUPINFOW, TerminateProcess, WaitForSingleObject,
        },
    },
};

#[derive(Clone, Copy)]
struct Win32Failure {
    api: &'static str,
    code: u32,
}

impl Win32Failure {
    fn capture(api: &'static str) -> Self {
        Self {
            api,
            code: unsafe { GetLastError() },
        }
    }

    fn into_napi_error(self, rollback: &[SuspendedRollbackFailure]) -> napi::Error {
        let detail = if rollback.is_empty() {
            String::new()
        } else {
            let failures = rollback
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("; ");
            format!(":rollback cleanup failed: {failures}")
        };
        napi::Error::from_reason(format!("DSH_WIN32:{}:{}{detail}", self.api, self.code))
    }
}

fn win32_error(api: &'static str) -> napi::Error {
    Win32Failure::capture(api).into_napi_error(&[])
}

fn startup_error(message: &str, rollback: &[SuspendedRollbackFailure]) -> napi::Error {
    let detail = if rollback.is_empty() {
        String::new()
    } else {
        let failures = rollback
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("; ");
        format!("; rollback cleanup failed: {failures}")
    };
    napi::Error::from_reason(format!("{message}{detail}"))
}

struct OwnedHandle(usize);
impl OwnedHandle {
    fn raw(&self) -> HANDLE {
        self.0 as HANDLE
    }
    fn close(&mut self) -> napi::Result<()> {
        close_owned_handle(&mut self.0, |raw| {
            if unsafe { CloseHandle(raw as HANDLE) } == 0 {
                Err(Win32Failure::capture("CloseHandle"))
            } else {
                Ok(())
            }
        })
        .map_err(|failure| failure.into_napi_error(&[]))
    }
}
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                CloseHandle(self.raw());
            }
        }
    }
}

fn create_job(limits: &JobLimits) -> napi::Result<OwnedHandle> {
    limits.validate()?;
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(win32_error("CreateJobObjectW"));
    }
    let job = OwnedHandle(raw as usize);
    let mut information: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    information.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if let Some(count) = limits.active_process_limit {
        information.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        information.BasicLimitInformation.ActiveProcessLimit = count as u32;
    }
    if let Some(bytes) = limits.job_memory_limit_bytes {
        information.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        information.JobMemoryLimit = bytes as usize;
    }
    if unsafe {
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            (&information as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(win32_error("SetInformationJobObject"));
    }
    if let Some(rate) = limits.cpu_rate {
        let mut cpu: JOBOBJECT_CPU_RATE_CONTROL_INFORMATION = unsafe { zeroed() };
        cpu.ControlFlags =
            JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
        cpu.Anonymous.CpuRate = rate as u32;
        if unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectCpuRateControlInformation,
                (&cpu as *const JOBOBJECT_CPU_RATE_CONTROL_INFORMATION).cast(),
                size_of::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(win32_error("SetInformationJobObject"));
        }
    }
    Ok(job)
}

/// Temporarily make only the caller-owned carrier handles inheritable.
struct InheritedHandles(Vec<(usize, u32)>);
impl InheritedHandles {
    fn enable(&mut self, handle: HANDLE) -> napi::Result<()> {
        if self.0.iter().any(|(known, _)| *known == handle as usize) {
            return Ok(());
        }
        let mut flags = 0;
        if unsafe { GetHandleInformation(handle, &mut flags) } == 0 {
            return Err(win32_error("GetHandleInformation"));
        }
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(win32_error("SetHandleInformation"));
        }
        self.0.push((handle as usize, flags & HANDLE_FLAG_INHERIT));
        Ok(())
    }

    fn restore(&mut self) -> Result<(), Win32Failure> {
        crate::restore_inherited_flags(&mut self.0, |handle, flags| {
            if unsafe { SetHandleInformation(handle as HANDLE, HANDLE_FLAG_INHERIT, flags) } == 0 {
                Err(Win32Failure::capture("SetHandleInformation"))
            } else {
                Ok(())
            }
        })
    }
}
impl Drop for InheritedHandles {
    fn drop(&mut self) {
        // Retry only flags that failed the explicit restore; never repeat successful calls.
        let _ = self.restore();
    }
}

fn descriptor_handle(fd: i32) -> napi::Result<HANDLE> {
    if fd < 0 {
        return Err(napi::Error::from_reason(
            "invalid Windows carrier descriptor",
        ));
    }
    let module = unsafe { GetModuleHandleW(null()) };
    if module.is_null() {
        return Err(win32_error("GetModuleHandleW"));
    }
    let address = unsafe { GetProcAddress(module, c"uv_get_osfhandle".as_ptr().cast()) };
    let address = address.ok_or_else(|| win32_error("GetProcAddress"))?;
    // libuv exports this C ABI from the host executable; its CRT descriptor table owns fd.
    let get: unsafe extern "C" fn(i32) -> isize = unsafe { std::mem::transmute(address) };
    let handle = unsafe { get(fd) };
    if handle == 0 || handle == -1 || handle == -2 {
        return Err(napi::Error::from_reason(format!(
            "uv_get_osfhandle returned an invalid handle for target fd {fd}"
        )));
    }
    Ok(handle as HANDLE)
}

fn control_block(handles: [HANDLE; 3], control: HANDLE) -> napi::Result<Vec<u8>> {
    let count = 8usize;
    let offset = 4 + count;
    let mut bytes = vec![0; offset + count * 8];
    bytes[..4].copy_from_slice(&(count as u32).to_le_bytes());
    for slot in 0..count {
        bytes[offset + slot * 8..offset + slot * 8 + 8].copy_from_slice(&u64::MAX.to_le_bytes());
    }
    for (fd, handle) in [
        (0, handles[0]),
        (1, handles[1]),
        (2, handles[2]),
        (7, control),
    ] {
        let kind = unsafe { GetFileType(handle) };
        if fd == 7 && kind != FILE_TYPE_PIPE {
            return Err(napi::Error::from_reason(
                "subprocess control descriptor is not a Windows pipe",
            ));
        }
        bytes[4 + fd] = 1 | if kind == FILE_TYPE_PIPE {
            8
        } else if kind == FILE_TYPE_CHAR {
            64
        } else {
            0
        };
        bytes[offset + fd * 8..offset + fd * 8 + 8]
            .copy_from_slice(&(handle as usize as u64).to_le_bytes());
    }
    Ok(bytes)
}

/// Keeps a successfully created suspended process from escaping failed Job setup.
struct SuspendedProcess {
    process: OwnedHandle,
    thread: OwnedHandle,
    resumed: bool,
    rollback_attempted: bool,
}

impl SuspendedProcess {
    fn rollback(&mut self) -> Vec<SuspendedRollbackFailure> {
        if self.resumed || self.rollback_attempted {
            return Vec::new();
        }
        self.rollback_attempted = true;
        let process = self.process.raw();
        settle_suspended_process(
            || {
                if unsafe { TerminateProcess(process, 1) } == 0 {
                    Err(unsafe { GetLastError() })
                } else {
                    Ok(())
                }
            },
            |timeout| match unsafe { WaitForSingleObject(process, timeout) } {
                WAIT_OBJECT_0 => Ok(()),
                WAIT_FAILED => Err(unsafe { GetLastError() }),
                status => Err(status),
            },
        )
    }
}

impl Drop for SuspendedProcess {
    fn drop(&mut self) {
        // Explicit error paths report rollback failures; Drop is the panic/early-exit fallback.
        let _ = self.rollback();
    }
}

#[napi]
pub struct NativeJob {
    process: Option<OwnedHandle>,
    job: Option<OwnedHandle>,
    pid: u32,
}

#[napi]
impl NativeJob {
    /// The caller supplies resolved UTF-16 paths and a complete environment block.
    #[napi(constructor)]
    pub fn new(options: SpawnOptions) -> napi::Result<Self> {
        let application = wide(&options.application, false)?;
        let mut command = wide(&options.command_line, false)?;
        let cwd = wide(&options.cwd, false)?;
        let environment = wide(&options.environment, true)?;
        if options.control.is_some_and(|fd| fd != 7) {
            return Err(napi::Error::from_reason(
                "Windows control carrier must be fd 7",
            ));
        }
        let job = create_job(&options.limits.unwrap_or_default())?;
        let handles = [
            descriptor_handle(options.stdin)?,
            descriptor_handle(options.stdout)?,
            descriptor_handle(options.stderr)?,
        ];
        let control = options.control.map(descriptor_handle).transpose()?;
        let mut inherited = InheritedHandles(Vec::new());
        for handle in handles {
            inherited.enable(handle)?;
        }
        if let Some(handle) = control {
            inherited.enable(handle)?;
        }
        let mut block = control
            .map(|handle| control_block(handles, handle))
            .transpose()?;
        let mut startup: STARTUPINFOW = unsafe { zeroed() };
        startup.cb = size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        startup.wShowWindow = 0;
        startup.hStdInput = handles[0];
        startup.hStdOutput = handles[1];
        startup.hStdError = handles[2];
        if let Some(ref mut bytes) = block {
            startup.cbReserved2 = bytes.len() as u16;
            startup.lpReserved2 = bytes.as_mut_ptr();
        }
        let mut information: PROCESS_INFORMATION = unsafe { zeroed() };
        if unsafe {
            CreateProcessW(
                application.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                environment.as_ptr().cast::<c_void>(),
                cwd.as_ptr(),
                &startup,
                &mut information,
            )
        } == 0
        {
            return Err(win32_error("CreateProcessW"));
        }
        let thread = OwnedHandle(information.hThread as usize);
        if information.hProcess.is_null() {
            return Err(napi::Error::from_reason(
                "CreateProcessW returned success with a NULL process handle; child exit could not be confirmed",
            ));
        }
        let mut child = SuspendedProcess {
            process: OwnedHandle(information.hProcess as usize),
            thread,
            resumed: false,
            rollback_attempted: false,
        };
        if unsafe { AssignProcessToJobObject(job.raw(), child.process.raw()) } == 0 {
            let primary = Win32Failure::capture("AssignProcessToJobObject");
            let rollback = child.rollback();
            return Err(primary.into_napi_error(&rollback));
        }
        if child.thread.raw().is_null() {
            let rollback = child.rollback();
            return Err(startup_error(
                "CreateProcessW returned success with a NULL thread handle",
                &rollback,
            ));
        }
        // Restore parent flags only after the suspended child is protected by the kill-on-close Job.
        // Any failure aborts before resume; child and Job Drop then roll back the still-suspended process.
        if let Err(primary) = inherited.restore() {
            let rollback = child.rollback();
            return Err(primary.into_napi_error(&rollback));
        }
        let previous_count = unsafe { ResumeThread(child.thread.raw()) };
        match classify_resume_thread(previous_count) {
            ResumeThreadOutcome::Resumed => {}
            ResumeThreadOutcome::ApiFailure => {
                let primary = Win32Failure::capture("ResumeThread");
                let rollback = child.rollback();
                return Err(primary.into_napi_error(&rollback));
            }
            ResumeThreadOutcome::UnexpectedSuspendCount(count) => {
                let rollback = child.rollback();
                return Err(startup_error(
                    &format!("ResumeThread returned unexpected previous suspend count {count}"),
                    &rollback,
                ));
            }
        }
        child.resumed = true;
        let process = OwnedHandle(child.process.0);
        child.process.0 = 0;
        Ok(Self {
            process: Some(process),
            job: Some(job),
            pid: information.dwProcessId,
        })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[napi]
    pub fn poll_process_exit(&self) -> napi::Result<Option<u32>> {
        let Some(process) = &self.process else {
            return Ok(None);
        };
        match unsafe { WaitForSingleObject(process.raw(), 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(process.raw(), &mut code) } == 0 {
                    return Err(win32_error("GetExitCodeProcess"));
                }
                Ok(Some(code))
            }
            WAIT_FAILED => Err(win32_error("WaitForSingleObject")),
            _ => Err(napi::Error::from_reason("unexpected process wait result")),
        }
    }

    #[napi]
    pub fn is_job_empty(&self) -> napi::Result<bool> {
        let Some(job) = &self.job else {
            return Ok(true);
        };
        let mut information: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        if unsafe {
            QueryInformationJobObject(
                job.raw(),
                JobObjectBasicAccountingInformation,
                (&mut information as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        } == 0
        {
            return Err(win32_error("QueryInformationJobObject"));
        }
        Ok(information.ActiveProcesses == 0)
    }

    #[napi]
    pub fn terminate(&self, code: u32) -> napi::Result<()> {
        if let Some(job) = &self.job {
            if unsafe { TerminateJobObject(job.raw(), code) } == 0 {
                return Err(win32_error("TerminateJobObject"));
            }
        }
        Ok(())
    }

    #[napi]
    pub fn close_process(&mut self) -> napi::Result<()> {
        if let Some(process) = &mut self.process {
            process.close()?;
        }
        self.process = None;
        Ok(())
    }

    #[napi]
    pub fn close_job(&mut self) -> napi::Result<()> {
        if let Some(job) = &mut self.job {
            job.close()?;
        }
        self.job = None;
        Ok(())
    }
}

#[napi]
pub fn probe_job_support() -> napi::Result<()> {
    create_job(&JobLimits::default())?.close()
}
