---
description: "Prebuilt system primitives for Linux confinement, POSIX Session locks, Windows UI Automation, window capture, controlled input, and capture-excluded overlays."
kind: "package-library"
---
# @deepseek-ai/node-addon-system

English | [中文](README.zh.md)

## Summary

Use the Linux `landlock-run` executable to confine subprocesses, `./flock` to acquire a POSIX write lock, `./uia` for bounded Windows control inspection and explicit actions, or `./capture` for a targeted window image. Platform packages contain the precompiled binaries; consumer installation never builds native code. Landlock policy and Session lifecycle remain with callers.

## Table of Contents

- [Use](#use)
- [Support](#support)
- [Development](#development)

## Use

`@deepseek-ai/node-addon-system/landlock-run` exports `launcherPath`, `probe`, and `grantArgs` for Landlock. Its executable name, flags, and failure semantics are defined by the [CLI contract](docs/cli-contract.md).

The [flock behavior contract](docs/flock-contract.md) maps descriptor, process, and advisory-lock semantics to independent native tests.

`@deepseek-ai/node-addon-system/flock` exports `tryLockExclusive(fd): Promise<void>`. Keep the descriptor open until completion. Acquisition uses nonblocking exclusive flock; contention rejects with `EAGAIN` or `EWOULDBLOCK`, and closing the final descriptor for the open file description releases the lock. See the [entry README](packages/entry/README.md).

Importing any entry does not load an addon. A missing Landlock executable probes unusable; a missing flock binding rejects acquisition. The entries never compile or silently grant unsupported behavior.

The independent `@deepseek-ai/node-addon-system/uia` entry owns Windows UI Automation sessions. The [UIA reference](docs/uia.md) defines threading, bounded reads with pattern state and sensitive rectangles, explicit Invoke, Value, Toggle, Selection, ExpandCollapse, Scroll, and Window actions, and the required process isolation for hard deadlines.

The independent `@deepseek-ai/node-addon-system/capture` entry provides window support probing, one-frame WGC capture with masks and numbered badges, and multi-frame burst fusion. The [capture reference](docs/capture.md) defines window identity, pixel budgets, masked-capture retries, burst layouts, PNG results, and caller-owned process deadlines.

The independent `./ocr` and `./notifications` entries provide CPU text recognition and permission-aware new-notification subscriptions. The [desktop reads reference](docs/desktop-reads/README.md) defines package identity, bounded results, explicit consent ownership and process cancellation.

The independent `@deepseek-ai/node-addon-system/input` entry provides fail-closed UIPI integrity inspection (`queryIntegrityLevel`), bounded Tier-2 `postClick`, and foreground Tier-3 `SendInput` operations coupled to physical `WH_MOUSE_LL`/`WH_KEYBOARD_LL` kill-switch hooks and `interruptInput`.

The independent `@deepseek-ai/node-addon-system/overlay` entry provides a click-through dual-theme (`day` Klein Blue / `night` Mecha Red) layered HUD that fails closed unless Windows accepts `WDA_EXCLUDEFROMCAPTURE`.

## Support

Linux x64/arm64 packages contain the static Landlock executable and separate glibc/musl `system.node` files. macOS x64/arm64 packages contain `system.node` only. Windows x64/arm64 packages contain `uia.node`; Windows locking still uses the Harness's existing implementation. Landlock additionally needs an enforcing Linux kernel. The [support matrix](docs/support-matrix.md) names builders and verification owners.

## Development

From this directory, `pnpm build:ts` builds the entry and `pnpm build:native` builds the host's declared native payload. On Linux/macOS, `pnpm build:test-oracle` builds the independent flock syscall fixture before `pnpm test`. Linux requires musl-gcc for a complete build; macOS uses cc. Windows uses pinned Rust and MSVC; its native workflow builds and requires an owned Win32 test window. See the [UIA verification commands](docs/uia.md#verification) and [release preflight](docs/release.md#preflight). The root `pnpm run build:native-system` builds only the current host addon for source tests.

The [architecture](docs/architecture.md), [packaging](docs/packaging.md), and [release procedure](docs/release.md) own implementation and publication details.

### Dev Note

None.
