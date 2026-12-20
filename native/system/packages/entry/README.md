---
description: "JavaScript entries for Linux confinement, POSIX flock, Windows UI Automation, and window capture."
kind: "package-library"
---
# @deepseek-ai/node-addon-system

English | [中文](README.zh.md)

The `./landlock-run` entry exports the Landlock launcher path, enforcement probe, grant arguments, and protocol constants. The independent `./flock` entry exports `tryLockExclusive(fd): Promise<void>`; importing these entries does not load an addon. The package has no root export.

The lock operation attempts `LOCK_EX | LOCK_NB` asynchronously. Keep the caller-owned descriptor open until completion; contention rejects with `EAGAIN`/`EWOULDBLOCK`, other syscall failures also reject, and errors carry their code, positive errno, and `syscall: 'flock'`. Native setup errors reject the same promise. Closing the last descriptor for the open file description releases the lock. The binding does not open, duplicate, close, or explicitly unlock descriptors.

Optional OS/CPU platform packages carry the binaries. Their `~x.y.z` dependency ranges allow later patches within the same minor version. Linux has `bin/landlock-run` and separate `bin/glibc/system.node` / `bin/musl/system.node`; macOS has `bin/system.node`; Windows x64/arm64 has `bin/uia.node`. Missing or unloadable flock bindings reject acquisition, without installation-time compilation. Landlock remains a separate executable with its existing fail-closed protocol; unsupported kernels/platforms probe unusable.

The independent `./uia` entry provides a caller-owned `UiaSession` for bounded Windows control-tree reads and explicit Invoke/SetValue actions. Importing it does not load the addon. A session uses one native MTA thread; `close()` releases its elements and thread. Call it inside a managed worker when a hard process deadline is required. Native payload failures never fall back to a different desktop. See the [UIA reference](../../docs/uia.md).

The independent `./capture` entry provides `captureSupported()` and synchronous `captureWindow(options)` for an explicitly identified window and optional pixel region. Importing it does not load the addon or create a UIA session. Use a managed helper for hard deadlines and an image store for complete PNG validation and persistence. See the [capture reference](../../docs/capture.md).

The C and Rust sources ship for auditability. See the workspace [architecture](../../docs/architecture.md), [support matrix](../../docs/support-matrix.md), and [CLI contract](../../docs/cli-contract.md).

The independent `./ocr` entry exposes local text-only recognition of an explicit window or crop; `./notifications` exposes permission probing and a bounded caller-owned new-notification subscription. Both require package identity and managed process deadlines. Without package identity, `ocrSupported()` returns `false` and `notificationsAccess()` returns `unavailable` before activating WinRT. Neither import loads an addon or requests permission. The [desktop reads reference](../../docs/desktop-reads/README.md) defines their execution and consent requirements.
