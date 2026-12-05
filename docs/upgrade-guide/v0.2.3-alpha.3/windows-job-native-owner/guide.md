---
kind: upgrade-guide
description: Ordinary Windows subprocess consumers must replace raw Koffi process and Job handles with NativeWindowsJob and package its Rust Node-API binary.
---
# Windows Job handles move to a native owner

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-win32-process` replaces its ordinary-process Koffi exports with a Rust Node-API owner. Custom consumers of those exports and source-build packagers are affected. `spawnNativeWindowsJob()` returns a `NativeWindowsJob` with a process id and lifecycle methods; raw process and Job handles stay inside Rust. `CurrentTokenProcessSpawnOptions` retains the resolved executable, command arguments, complete environment, and runner-owned stdio descriptors.

The restricted-token ACL sandbox keeps its Koffi operations. Public subprocess results, the private runner IPC protocol, and persisted Session formats do not change. Installed applications use the packaged binary; users do not compile Rust during installation.

## Migration

1. Replace ordinary-process calls as follows, keeping creation inside the isolated Node runner:

   | Removed export or call | Replacement |
   |---|---|
   | `spawnCurrentTokenJobProcess(api, options)` | `spawnNativeWindowsJob(options)` |
   | `probeCurrentTokenJobSupport(api)` | `probeNativeWindowsJobSupport()` |
   | `pollProcessExit(api, process)` | `owner.pollProcessExit()` |
   | `isJobEmpty(api, job)` | `owner.isJobEmpty()` |
   | `terminateJob(api, job, code)` | `owner.terminate(code)` |
   | `closeHandleChecked(api, process, detail)` | `owner.closeProcess()` |
   | `closeHandleChecked(api, job, detail)` | `owner.closeJob()` |

2. Replace ordinary-path `CurrentTokenProcessBindings` and raw-handle storage with `NativeWindowsJob`. `Win32ProcessBindings` no longer provides `createProcessW`, `queryInformationJobObject`, or `terminateJobObject`. Keep direct exit and whole-Job emptiness separate: closing the Job terminates remaining descendants. Native failures retain `Win32Error` with `api` and `win32Code`.
3. For source builds on Windows, install the Rust version in `packages/subprocess/win32-process/native/rust-toolchain.toml` (currently `1.100.1`), MSVC C++ build tools, and the Windows SDK. Run `pnpm --filter @deepseek-ai/dsh-win32-process build:native --arch x64` or `--arch arm64` with the matching MSVC Rust target installed. The script statically links the CRT.
4. Include `native/prebuilds/win32-<arch>/dsh_windows_job.node` and its adjacent `dsh_windows_job.json` from the package. Run `pnpm --filter @deepseek-ai/dsh-win32-process verify:native --arch x64` for the selected architecture. Custom packagers must honor `dsh.native`; the native loader does not fall back to Koffi when the binary is missing or incompatible.
5. On Windows, verify direct exit, descendant cleanup, and inherited control-pipe traffic through `subprocess-local/tests/native-windows.spec.ts` and `control.spec.ts`. See the [package documentation](../../../../packages/subprocess/win32-process/README.md) for ownership limits. Existing session data needs no migration.
