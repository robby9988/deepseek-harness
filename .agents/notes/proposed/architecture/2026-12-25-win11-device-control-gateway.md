# Agent Note: Win11 unified device-control gateway

Status: proposed

English | [中文](2026-12-25-win11-device-control-gateway.zh.md)

## Problem

Windows desktop access currently lives as a standalone connector (`@deepseek-ai/dsh-windows-desktop`) that registers Windows-specific tools directly without a shared capability seam. That structure leaves four gaps: mobile providers (Android and iOS) have no provider-neutral registration or shared policy layer; UI Automation exposes only `Invoke` and `Value` patterns with verbose per-node JSON and no controlled input router or physical kill-switch for custom-drawn controls; window screenshots lack per-frame pixel masking for sensitive controls and multi-frame temporal state deduplication, accelerating image-budget offload and KV-cache breaks ([image offload](../../../../packages/compaction/compaction-image-offload/README.md)); and mutation approval prompts every write uniformly with opaque element identifiers instead of separating auto-approved low-risk reads/actions from human-readable high-risk decisions.

## Proposal

Introduce a three-role capability seam under a new optional package group `packages/device-control/` paired with incremental Rust upgrades inside `@deepseek-ai/node-addon-system` (`uia.node`). Phase 1 implements the full Windows 11 provider and policy gateway while reserving mobile provider interfaces (`DeviceKind`, virtual-display metadata, and touch-gesture actions) for later phases.

### Capability seam and package topology

`@deepseek-ai/dsh-device-control` owns `ctx.deviceControl`, branded opaque identifiers (`DeviceId`, `TargetId`, `SnapshotId`, `SegmentId`, `ActionId`), the monotonic `steeringEpoch` cancellation token and read-only `observeShadow` hook for later duplex scheduling, the `DeviceProvider` interface, the out-of-band privacy and risk gateways, the cross-modal feedback planner, the semantic XML renderer, and durable `SessionEventMap` audit events. `@deepseek-ai/dsh-device-win32` registers the Windows 11 provider over per-agent disposable Node workers and directly replaces the legacy UIA, capture, local OCR, and `desktop:` GUI-control paths in [windows-desktop](../../../../packages/connector/windows-desktop/README.md), narrowing `windows-desktop` to Office COM, clipboard, CIM queries, and OS notifications with an accompanying upgrade guide. `@deepseek-ai/dsh-tool-device-control` registers four stable tools (`device_list`, `device_inspect`, `device_capture`, `device_act`) to preserve tool-schema prefix caching, and `@deepseek-ai/dsh-client-ui-device-control` renders four-part human-readable approval detail and redacted target crops through the existing `conversation.approval.detail` slot in [ui-approval](../../../../packages/client/ui-approval/README.md). Consumers call only `ctx.deviceControl` and never bypass the gateway to invoke a provider directly ([capability seams](../../../../docs/capability-seams.md)).

### Out-of-band privacy and tiered approval gateway

Host code enforces all privacy and approval checks deterministically without accepting model-supplied approval flags. Before any inspection or capture, a configurable deny-list blocks password managers, system credential/UAC interfaces, and configured banking or authenticator applications with `DEVICE_PRIVACY_BLOCKED`. For ordinary windows containing `password: true` or sensitive controls, the native capture pipeline paints solid opaque blocks directly onto each raw BGRA frame before tile diffing, PNG encoding, or local OCR, and verifies `GetWindowRect` and top-level occlusion before and after frame acquisition; geometry drift discards the frame with `DEVICE_TOCTOU_RETRY_REQUIRED`.

Risk evaluation separates auto-approved low-risk operations from mandatory human-approved high-risk operations. Read-only observations (after privacy filtering) and non-destructive semantic Tier-1 UIA actions (`scroll`, `expand_collapse`, non-submit `select`, non-security `toggle`, window focus/restore) auto-approve when the target is outside privileged/messaging apps, carries no high-risk action wording, and had no external visual drift since the previous segment, while still writing a durable `device-control/action` audit record. High-risk semantic writes (payment, transfer, delete, external send/publish, install/uninstall, credential/system edits), all Tier-2 `PostMessage` calls, all Tier-3 `SendInput` pointer/keyboard calls, and the first write after detected external drift route through [user-approval](../../../../packages/interaction/user-approval/README.md) with generation-bound cancellation and a bilingual four-part `displayReason` stating the target application/window, exact action, triggered risk rule and consequence, and background-versus-foreground control mode.

### Native Rust upgrades in `native/system`

All Windows native additions remain inside the existing Rust `uia.node` PE32+ payload and run synchronously inside per-agent disposable helpers bounded by outer process timeouts and confirmed exit:

- `./uia` ([uia reference](../../../../native/system/docs/uia.md)): add `Toggle`, `SelectionItem`, `ExpandCollapse`, `Scroll`, and `Window` patterns while preserving `SetAutoSetFocus(false)`, single-use snapshot consumption, ancestry/PID revalidation, and password value redaction; export window-relative `sensitiveRects` for pixel masking.
- `./capture` ([capture reference](../../../../native/system/docs/capture.md)): add an event-driven WGC `FrameArrived` burst pipeline with adaptive quiet settle (`quietMs` default `250`, hard cap `maxObserveMs` default `1200`, configurable via `Config`), in-place BGRA masking, `32x32` tile MAD deduplication, 64-bit dHash cross-segment seam alignment (`aligned` versus `external_drift_detected`), coordinate-origin-preserving composite layout (full settled anchor at `(0, 0)` with compact 1:1 ROI temporal strip appended below), and optional sparse Set-of-Mark badges (capped at `40` visible actionable/unlabeled targets with edge collision avoidance).
- `./input` (opt-in, disabled by default): verify process integrity levels before dispatch (`DEVICE_UIPI_BLOCKED`), support allowlisted Classic Win32 `PostMessage`, and couple Tier-3 `SendInput` to a worker-owned low-level hook thread (`WH_MOUSE_LL` physical `LLMHF_INJECTED == 0` deadband `>= 24px` and `WH_KEYBOARD_LL` double-`Esc` or `Pause`) that aborts in-flight sequences within milliseconds and returns `DEVICE_INTERRUPTED_BY_USER`.
- `./overlay`: create a native `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE` preview HUD with verified `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` (failing closed if exclusion is refused) styled to the active Day/Night accent colors.

### Cross-modal semantic tags and L0–L3 feedback

Canonical tool results persist structured JSON and durable `ctx.attachments` references; deterministic `output.render` projects pruned semantic trees into standard ASCII XML tags (`<device_state>`, `<ui_tree>`, `<btn>`, `<input>`, `<chk>`, `<pwd>`, `<action_feedback>`, `<tree_diff>`, `<visual>`) with short numeric IDs (`1..N`) aligned to sparse SoM badges and normalized `0..1000` window coordinates (`coord="norm1000"`). No vendor-specific control tokens are emitted, and all untrusted on-screen text is strictly XML-escaped to prevent tag breakout and prompt injection.

After each `device_act`, local UIA tree diffing and WGC tile diffing choose the cheapest sufficient feedback tier without mutating prior session attachments: L0 returns tree diff only with zero images when UIA fully accounts for all changed tiles; L1 attaches only the cropped 1:1 ROI multi-frame temporal strip when off-tree transient visuals occur; L2 emits a refreshed semantic tree and full settled anchor frame (with sparse SoM) on large transitions, sparse/empty UIA trees, or external drift; L3 allows explicit caller override (`visual: "full"`, `som: false`).

## Alternatives considered

**Uniform contact-sheet grid screenshots (2x2 or 2x3 full-window tiles).** Downscaling full desktop windows into equal quadrants inside `maxDimension` limits degrades 12px UI typography and introduces coordinate confusion across sub-frames; keeping the settled anchor at `(0, 0)` with a 1:1 ROI temporal strip appended below preserves text legibility and zero-offset coordinates.

**Embedding external desktop agents or sidecar daemons (`DeskDive`, `Cua` computer-server, `Bytebot`, `Pinky` Go core).** Shipping separate runtimes duplicates agent loops, approval state, and session audit logs, reintroduces persistent zombie daemons or container overhead, and breaks per-agent worker containment and package signing policy.

**Silent fallback from UIA to `SendInput` or hidden `CreateDesktopW` switching.** Silent coordinate fallback violates fail-closed mutation ownership and risks mis-clicks under focus races, while hidden Win32 desktops cause blank frames or hangs in modern UWP and Electron applications.

**Provider-specific grounding control tokens in tool output.** Injecting model-specific special tokens breaks cross-provider model switching through `ctx.llm` and increases prompt-injection exposure compared to strictly escaped standard ASCII XML tags.

## Acceptance criteria

- `packages/device-control/device-control` passes 100% file coverage across privacy deny-list blocking, deterministic low-risk auto-approval versus high-risk human approval, bilingual four-part `displayReason` generation, XML escaping against breakout vectors, L0–L3 feedback selection, approval-service unload cancellation, and a mock mobile provider contract test.
- `native/system` portable Rust tests and Windows fixture runs (`DSH_UIA_TEST_FIXTURE`) verify all five added UIA patterns, zero-leak BGRA password masking with TOCTOU rejection on window move, WGC multi-frame tile deduplication and cross-segment seam drift detection, sparse SoM layout, UIPI blocking, physical mouse/double-`Esc` kill-switch abort, and WGC capture exclusion of the native HUD overlay.
- Keyless recorded-session snapshots and live Windows 11 runs confirm append-only KV-cache prefix preservation, measurable token reduction from semantic XML and L0/L1 feedback tiers, and dual-theme `conversation.approval.detail` rendering under `build`, `test:coverage`, `doc-sync`, and `verify-client-ui-i18n`.

## Risks

- Foreground `SendInput` remains vulnerable to sudden external OS focus changes outside our process; coupling Tier-3 actions to mandatory human approval, external-drift detection, and a low-level physical kill-switch bounds blast radius but cannot make foreground injection transactional.
- Windows UIPI and UWP/AppContainer boundaries still block elevated targets from a Medium-IL worker; failing loudly with `DEVICE_UIPI_BLOCKED` avoids silent no-ops at the cost of leaving elevated administration dialogs manual.
- Direct replacement of legacy `windows-desktop` GUI tools (`windows_uia_*`, `windows_capture_window`, `windows_ocr_window`) and config keys is a breaking surface change that requires an upgrade guide and updated connector tests in the same milestone.
