# Support matrix

| Platform package suffix | Builder | Payload |
|---|---|---|
| linux-x64 | ubuntu-24.04 | static Landlock executable; glibc and musl system.node |
| linux-arm64 | ubuntu-24.04-arm | static Landlock executable; glibc and musl system.node |
| darwin-x64 | macos-15-intel | system.node |
| darwin-arm64 | macos-latest | system.node |
| win32-x64 | windows-2025 | uia.node |
| win32-arm64 | windows-11-arm | uia.node |

The stable Node-API v8 addon is built once per platform/libc and exercised by CI under Node 20, 22, 24, and 26. macOS builds target 11.0 or later. Linux binding selection uses the running Node process's libc; the static launcher serves both libc variants.

Landlock additionally requires an enforcing Linux kernel. The functional probe determines full, partial, or unusable enforcement; kernel version alone is not an availability guarantee.

Windows has a separate addon for UI Automation and window capture; it has neither a Landlock launcher nor the POSIX flock addon. WGC capture additionally requires Windows 10 version 1903 or later and a supported interactive graphics session. The Harness retains its existing Windows semaphore implementation. Other CPU/OS combinations have no published platform package: Landlock and capture probe unusable, and flock acquisition rejects. New platform support requires a native builder and installed-artifact verification.

The Windows workflows own native UIA and window-capture execution against a compiled, test-owned Win32 window. They require the fixture path explicitly and exercise the same addon bytes under Node 20, 22, 24, and 26. Non-Windows metadata tests and cross-target compilation do not replace this runtime verification. Windows Desktop installation/signing remains a separate x64 verification path.
