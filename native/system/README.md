---
description: "Prebuilt system primitives for Linux confinement, POSIX Session locks, and Windows UI Automation."
kind: "package-library"
---
# @deepseek-ai/node-addon-system

English | [中文](README.zh.md)

## Summary

Use the Linux `landlock-run` executable to confine subprocesses, the `./flock` entry to acquire a POSIX write lock, or `./uia` for bounded Windows control inspection and explicit actions. Platform packages contain the precompiled binaries; consumer installation never builds native code. Landlock policy and Session lifecycle remain with callers.

## Table of Contents

- [Use](#use)
- [Support](#support)
- [Development](#development)

## Use

`@deepseek-ai/node-addon-system/landlock-run` exports `launcherPath`, `probe`, and `grantArgs` for Landlock. Its executable name, flags, and failure semantics are defined by the [CLI contract](docs/cli-contract.md).

The [flock behavior contract](docs/flock-contract.md) maps descriptor, process, and advisory-lock semantics to independent native tests.

`@deepseek-ai/node-addon-system/flock` exports `tryLockExclusive(fd): Promise<void>`. Keep the descriptor open until completion. Acquisition uses nonblocking exclusive flock; contention rejects with `EAGAIN` or `EWOULDBLOCK`, and closing the final descriptor for the open file description releases the lock. See the [entry README](packages/entry/README.md).

Importing any entry does not load an addon. A missing Landlock executable probes unusable; a missing flock binding rejects acquisition. The entries never compile or silently grant unsupported behavior.

The independent `@deepseek-ai/node-addon-system/uia` entry owns Windows UI Automation sessions. The [UIA reference](docs/uia.md) defines threading, bounded reads, explicit actions, and the required process isolation for hard deadlines.

## Support

Linux x64/arm64 packages contain the static Landlock executable and separate glibc/musl `system.node` files. macOS x64/arm64 packages contain `system.node` only. Windows x64/arm64 packages contain `uia.node`; Windows locking still uses the Harness's existing implementation. Landlock additionally needs an enforcing Linux kernel. The [support matrix](docs/support-matrix.md) names builders and verification owners.

## Development

From this directory, `pnpm build:ts` builds the entry and `pnpm build:native` builds the host's declared native payload. On Linux/macOS, `pnpm build:test-oracle` builds the independent flock syscall fixture before `pnpm test`. Linux requires musl-gcc for a complete build; macOS uses cc. Windows uses pinned Rust and MSVC; its native workflow builds and requires an owned Win32 test window. See the [UIA verification commands](docs/uia.md#verification) and [release preflight](docs/release.md#preflight). The root `pnpm run build:native-system` builds only the current host addon for source tests.

The [architecture](docs/architecture.md), [packaging](docs/packaging.md), and [release procedure](docs/release.md) own implementation and publication details.

### Dev Note

None.
