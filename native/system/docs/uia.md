# Windows UI Automation

This reference defines the native `@deepseek-ai/node-addon-system/uia` capability. It supports bounded control inspection and explicit Invoke, SetValue, Toggle, Select, ExpandCollapse, Scroll, and Window operations on Windows x64 and arm64. The entry resolves a precompiled `uia.node` from its matching optional platform package; importing it does not load the addon. There is no installation-time compiler, third-party driver, or fallback to a different control mechanism.

## Session ownership

The caller creates a `UiaSession` with explicit connection and transaction timeouts and a snapshot lifetime. The [entry source](../packages/entry/src/uia.ts) owns its typed API and validation. A session owns one native MTA thread, its COM apartment, and retained element references. No COM interface is passed between JavaScript callers or shared through a global element cache. `close()` releases the references and joins that thread; repeated calls are inert after successful close and preserve the original failure after a failed close.

All methods are synchronous. UIA connection and transaction timeouts bound provider waits where Windows honors them; they are not a process deadline. Call this API inside a disposable helper process when a hard timeout is required. The supervising process owns termination and restart. A blocked native call, including close, must never block the desktop host's event loop.

## Bounded reads and retained targets

`snapshot()` selects an explicit window handle or the foreground window. It applies separate limits to returned nodes, scanned nodes, tree depth, text length, and serialized result bytes. The result carries a canonical window handle, process identity, node identities, and explicit truncation reasons. Control descriptions expose the supported `invoke`, `value`, `toggle`, `selection`, `expand_collapse`, `scroll`, and `window` patterns; `selection` means SelectionItem, the pattern `select()` acts on. Password values are not read.

Each node carries `state`, a comma-separated list of the pattern states its control currently reports: `toggle=on`, `toggle=off`, or `toggle=mixed`; `selected`; `expanded`, `collapsed`, or `partially_expanded`; `hscroll` and `vscroll`; and `maximized`, `minimized`, or `normal`. A password control always reports an empty `state`. The snapshot also carries `windowBounds`, the top-level window's physical pixel rectangle, and `sensitiveRects`, the window-relative physical pixel rectangles of every password control clamped to the window. All coordinates are physical pixels: the native layer rescales the DPI-virtualized coordinates this host process receives, so `sensitiveRects` align with a captured frame of the same window.

Each successful read replaces the session's retained snapshot. Snapshot and element identities belong to that session and expire after its configured lifetime. An action accepts only a retained element, checks its window and process, and revalidates its ancestry. The native state consumes the snapshot before attempting the operation, including an operation that fails. Callers must read again before the next action.

`invoke()` uses InvokePattern. `setValue()` uses a writable ValuePattern and accepts an empty string to clear a control. `toggle()` uses TogglePattern, `select()` uses SelectionItemPattern, and `expandCollapse()` uses ExpandCollapsePattern to expand or collapse its control. `scroll()` uses ScrollPattern with a `direction` of `up`, `down`, `left`, or `right` and an `amount` of `small` or `large`, which maps to the pattern's small or large decrement or increment. Disabled controls, unsupported patterns, read-only values, stale identities, and unavailable elements fail explicitly. The native layer does not inject mouse or keyboard input, elevate privileges, approve actions, or retry an uncertain write. A lost helper response cannot prove that an action did not occur; its supervisor must report an unknown outcome before another action is attempted.

`windowOp()` acts on the snapshot's window instead of an element and consumes the snapshot the same way. `minimize`, `maximize`, and `restore` use WindowPattern; `close` uses WindowPattern's Close. `focus` is the one operation that changes the foreground window: it calls SetForegroundWindow explicitly and fails with `UIA_OPERATION_FAILED` when Windows refuses, never activating the window implicitly. An addon built before these operations existed reports `UIA_UNAVAILABLE` for them while `snapshot()`, `invoke()`, and `setValue()` keep working.

## Verification

The Windows native workflow builds with the crate's pinned Rust toolchain, MSVC, static CRT, and stable Node-API v8. It compiles a test-owned Win32 window with standard controls and runs the native behavior tests against that executable. CI sets `DSH_UIA_TEST_FIXTURE`; a missing or failed fixture under that setting fails the job. Local runs without a Windows fixture explicitly skip native execution. The same addon bytes are tested under the supported Node versions in the [support matrix](support-matrix.md).

From `native/system` on a Windows builder, the workflow runs:

```powershell
pnpm build:ts
pnpm build:native
pnpm build:test-uia
$env:DSH_UIA_TEST_FIXTURE = Join-Path (Get-Location) 'test/bin/uia-window.exe'
pnpm test:uia
pnpm test:packaging
```

Portable tests validate package metadata, PE architecture and actual Node-API exports, and package-manager invocation without a Windows command shell. Rust core tests and cross-target compilation exercise logic and type integration. These checks do not verify Windows COM execution, desktop access, installer signing, or action latency; the Windows native workflow and Desktop verification own those results. [Release preflight](release.md#preflight) additionally installs the packed platform and entry tarballs and constructs/closes an installed session.
