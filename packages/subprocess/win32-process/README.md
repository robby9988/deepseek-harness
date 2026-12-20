---
description: "Low-level Win32 process primitives for maintainers implementing or debugging the Windows ACL sandbox and ordinary subprocess Job runner."
kind: "package-library"
---

# @deepseek-ai/dsh-win32-process

English | [中文](README.zh.md)

## Summary

This low-level Win32 process library is consumed by the Windows ACL sandbox and the ordinary subprocess Job runner. Rust owns ordinary process and Job handles through Node-API; the restricted-token sandbox retains the shared Koffi bindings. The library does not choose sandbox policy or public child behavior. Read this page when maintaining either native process path or checking its handle-lifetime limits.

## Table of Contents

- [Behavior](#behavior)
- [Header verification](#header-verification)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="behavior"></a>
## Behavior

- **One reusable ABI owner** — `abi.ts` owns the sandbox binding constants and x64 layouts; ordinary Rust bindings use `windows-sys` types. `ffi.ts` lazily loads `kernel32.dll` and `advapi32.dll`, verifies `STARTUPINFOW` and `PROCESS_INFORMATION`, exposes typed operations and error formatting, and lets sandbox policy bind its remaining APIs through the same loaded libraries. A failed checked call throws `Win32Error`, a `HarnessError` with code `WIN32_ERROR` whose `api` and `win32Code` fields name the call; callers that own the failing operation wrap it in their own coded error with the `Win32Error` as `cause`.
- **Restricted-token creation** — `RestrictedProcessSpawnOptions` requires the sandbox's primary token and uses `CreateProcessAsUserW`. Piped and inherited-stdio paths share command-line quoting, cwd, the restricted-token null-environment policy, checked return values, and handle cleanup.
- **Piped process primitive** — `spawnPipedProcess()` creates anonymous stdin/stdout/stderr pipes, closes stdin immediately, returns the two read ends, and leaves process waiting and pipe draining to the caller. Every decoded pipe end and child handle is registered as soon as it becomes known. A failure after child creation restores any still-open parent inheritance flags, attempts to terminate the known child, then independently closes every still-owned handle; a close or scratch-free failure does not stop sibling cleanup or replace an earlier operation error. The child process and stdout/stderr read ends transfer to the caller only after parent pipe ends and the thread handle close successfully, and both scratch allocations are freed successfully. A successful CreatePipe with a null output is treated as an invalid result, not decoded from a stale last-error value. Unknown outputs after a native decode failure are not guessed.
- **Inherited-stdio Job primitive** — `spawnInheritedJobProcess()` uses the shared Koffi bindings to create a kill-on-close Job, enable inheritance on the caller-owned standard handles, and create the restricted child suspended. It releases scratch records and restores inheritance flags before assigning the Job and resuming. A failed preparation aborts handle transfer; cleanup independently attempts known child termination and closes owned child and Job handles. Caller-owned token and standard handles remain borrowed. A cleanup failure is not proof of child exit or handle release; unknown decoded outputs are never guessed.
- **Ordinary Job runner primitive** — `CurrentTokenProcessSpawnOptions` requires a resolved `applicationName`, the complete target environment, and three runner CRT descriptors dedicated to target stdin, stdout, and stderr. `spawnNativeWindowsJob()` creates a Rust owner that maps those descriptors to OS handles through Node's exported `uv_get_osfhandle()`, rejects invalid results, temporarily marks the handles inheritable, and passes them through `STARTF_USESTDHANDLES`. It sends a sorted UTF-16LE environment block with `CREATE_UNICODE_ENVIRONMENT`, creates the target suspended through `CreateProcessW`, assigns it to an unnamed kill-on-close Job, and resumes it only after assignment. The original command-line argv entry remains unchanged, and the runner can close its carrier descriptors without touching Node's own standard streams. The initial ResumeThread call must report a previous suspend count of exactly one; zero or any larger count aborts ownership transfer and triggers suspended-child rollback rather than returning a child that may still be suspended.
- **Malformed native process information** — A successful `CreateProcessW` with a NULL process handle is rejected after taking ownership of any returned thread handle; child exit cannot be confirmed. With a non-NULL process handle and NULL thread handle, the runner assigns the child to its kill-on-close Job before attempting bounded rollback, and never resumes it. These errors do not use a stale last-error value.
- **Bounded native startup rollback** — the Rust ordinary runner checks `TerminateProcess`, then waits at most 5 seconds for the suspended process to become signalled. A failed termination is harmless only if the wait independently confirms exit. Failure or timeout keeps exit unconfirmed and appends cleanup diagnostics to the original Win32 failure without changing its API name or code; no successful owner is returned. Inheritance restoration attempts every handle and retains only failed flags for a best-effort Drop retry. RAII still closes owned handles after an unconfirmed wait.
- **Native Job quotas** — `WindowsJobLimits` optionally sets active process count, total committed memory bytes, and CPU hard cap (`cpuRate` 1–10,000). TypeScript configuration and IPC validate positive safe integers; the native boundary repeats validation before creating a target. `SetInformationJobObject` applies the limits before resume; a rejected limit aborts spawn. The kill-on-close flag remains enabled, and no breakaway permission is added. The private terminal relay uses this same primitive, so the shell inherits the Job when it starts.
- **Ordinary settlement operations** — `pollProcessExit()` publishes direct exit separately, while `isJobEmpty()` reads `QueryInformationJobObject(JobObjectBasicAccountingInformation)` until `ActiveProcesses` reaches zero. These methods run on one `NativeWindowsJob` owner whose raw process and Job handles never enter JavaScript. Explicit close methods release them; Rust destruction and runner exit also close remaining handles.
- **Explicit settlement ownership** — `waitForProcessExit()` waits and closes a sandbox process handle; ordinary runner process polling, Job accounting, and checked Job termination/closure remain separate operations. `drainPipe()` reuses one native count slot while draining, frees it, and closes the pipe read handle. Both attempt scratch release and `CloseHandle` independently, check the close BOOL, and preserve an earlier wait/read error over cleanup failures. Each caller owns its result composition and returned handles.

Process creation sets `STARTF_USESHOWWINDOW` with `SW_HIDE` before target code runs. It preserves console inheritance and does not add `CREATE_NO_WINDOW` or `CREATE_NEW_CONSOLE`, which can fail DLL initialization under the restricted token. Existing parent console windows are not hidden.

The Windows ACL sandbox adds SID, DACL, grant, workspace, and public child policy above these primitives.

- **Inherited control descriptor** — Job creation accepts an optional fd-7 pipe. `STARTUPINFO.cbReserved2/lpReserved2` carries an eight-slot CRT descriptor table with standard handles, closed slots 3–6, and the control pipe at slot 7. The table remains allocated through CreateProcess; cleanup attempts to reset every successfully enabled handle on success and failure, even if another reset throws. Initializing the slot before Node starts avoids overwriting descriptors Node has already allocated.

<a id="header-verification"></a>
## Header verification

The process, stdio, and Job constants plus selected structure sizes and offsets are checked against the MinGW Windows headers by [`verify/abi-probe.cpp`](verify/abi-probe.cpp):

```sh
g++ -std=c++20 -municode -O2 -o abi-probe.exe verify/abi-probe.cpp && ./abi-probe.exe
```

The Koffi `STARTUPINFOW` and `PROCESS_INFORMATION` definitions also assert their 64-bit sizes at module load. The probe additionally fixes pointer and handle widths, the Unicode-environment flag, and the basic Job accounting record size and `ActiveProcesses` offset used to determine quiescence; it remains the evidence for the other recorded offsets and constants.

<a id="model-experience"></a>
## Model Experience

### Process primitives

#### What the model sees

Nothing directly. The package exposes `Win32ProcessBindings`, `NativeWindowsJob`, and process primitives to the sandbox and ordinary runner, which own all model-visible tools, output, and diagnostics; this package contributes no prompt text or tool schema.

#### Token effect

None directly. Consumers decide whether process output enters a tool result or later model request.

#### KV Cache effect

The package contributes no stable request prefix, so it does not invalidate model KV caches.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Windows native owner** — `pnpm --filter @deepseek-ai/dsh-win32-process build:native` requires Rust and the Windows MSVC toolchain. Packaging builds the locked crate with a statically linked CRT, verifies the target PE Node-API export, and records its SHA-256 beside `native/prebuilds/win32-<arch>/dsh_windows_job.node`. The manifest declares this payload through `dsh.native`; installation never compiles it or requires a separate VC runtime for this addon. Missing or incompatible binaries reject the native call without switching to Koffi. The build supports x64 and ARM64 through the matching MSVC target. Compiler intermediates use a temporary directory outside the package; an explicit `CARGO_TARGET_DIR` must also name an external cache.
- **npm release payload** — The [Windows artifact workflow](../../../.github/workflows/windows-process-native.yml) builds both x64 and ARM64 binaries and loads each on its matching Windows host before upload. Both npm release workflows download those artifacts before packing. `release:pack` checks the binaries and inventories inside the actual tarball with the native verifier and rejects missing or incompatible files. A local release pack also requires both architectures; a non-Windows source build does not supply them. Desktop staging instead builds and verifies the selected native target inside its final runtime and creates no npm publication record.
- **Windows-only native loading** — importing the generic types is portable, but resolving the binding table loads Windows DLLs and fails on other hosts. Cross-platform tests inject a binding table instead of loading native APIs.
- **No public process service** — the package intentionally does not wrap its primitives in Cordis or Node streams. A consumer must own its policy, async scheduling, output limits, cancellation, and final handle closure.
- **Restricted-token null environment** — the `CreateProcessAsUserW` sandbox primitives pass a null environment block and establish changes through `SetEnvironmentVariableW` first because an explicit block through Koffi fails with `ERROR_INVALID_PARAMETER`. The ordinary `CreateProcessW` runner instead requires a complete target environment and passes a sorted, double-NUL-terminated UTF-16LE block, including `=X:` drive entries, without mutating its own environment.
- **No standalone process API** — the package exposes the operations current sandbox and ordinary-runner consumers need, but it does not own Node streams, public handles, output policy, cancellation, or durable state.
- **Create-to-assignment interruption** — the target starts suspended and cannot execute before Job assignment, but an external termination of the runner in the narrow interval between process creation and assignment can leave the suspended target behind. The package does not claim atomic Job attachment.
- **Unknown process-information output** — if native creation throws without decoded output, or the first `PROCESS_INFORMATION` decode throws after successful creation, rollback can attempt to release only known scratch and the Job. It does not retry decoding or guess the hidden process/thread handles; an unassigned suspended child may remain. Cleanup failures likewise leave release or termination unconfirmed.
- **Header evidence is architecture-specific** — the committed ABI probe and layout constants cover the repository's current 64-bit Windows targets. A new pointer width or incompatible Windows ABI requires updating the probe before support is claimed.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
