# Device control

English | [中文](device-control.zh.md)

Device control lets a model inspect and operate a Windows 11 desktop or a reserved Android and iOS target through one provider-neutral gateway. DSH owns the privacy deny-list, the risk tiers, the approval flow, feedback planning, and the audit trail; a provider owns the platform mechanics behind [`ctx.deviceControl`](../../packages/device-control/device-control/README.md).

## Vocabulary

Every identifier is a branded string: `DeviceId` for a registered device, `TargetId` for one addressable window, virtual display, or activity, `SnapshotId` for one UI tree snapshot, `SegmentId` for one burst segment, and `ActionId` for one dispatched action. A `DeviceTarget` carries the application identifier, display name, bounds in physical pixels, DPI scale, foreground flag, and optional `win32` (`windowHandle` as a decimal or `0x` hex string, `processId`, `windowClass`, `integrityLevel` including `unknown` for unreadable levels, `aumid`) or reserved `mobile` (`packageName`, `activityName`, `displayId`, `isVirtualDisplay`, `screenLocked`) metadata.

A `UiTreeSnapshot` holds `UiNode` entries addressed by a snapshot-unique `shortId`. Each node carries a `SemanticRole`, the interaction `patterns` it supports, `password` and `sensitive` flags, a `normBox` in thousandths of the target (`0..1000`) beside its `physicalBox`, a `state` string, and the `source` that produced it (`uia`, `ax`, `ocr`, or `visual`). `seamContinuity` reports whether consecutive snapshots line up: `initial`, `aligned`, or `external_drift_detected`.

`DeviceAction` is a closed union. Tier 1 semantic actions (`invoke`, `set_value`, `toggle`, `select`, `expand_collapse`, `scroll`, `window_op`) address nodes by `shortId`. Tier 2 (`post_click`) sends a bounded window message. Tier 3 (`pointer_click`, `pointer_drag`, `pointer_scroll`, `key_combo`, `type_text`) takes over the physical pointer or keyboard in the foreground. `touch_tap`, `touch_swipe`, `touch_long_press`, `device_key`, and `launch_app` are reserved for mobile providers.

## Privacy gateway

Host code applies the deny-list before every read and write; model input never carries an approval flag. `privacy.blockedApps`, `privacy.blockedWindowClasses`, and `privacy.blockedPackages` match `appIdentifier`, `win32.windowClass`, `win32.aumid`, and `mobile.packageName` case-insensitively by substring, so `keepass` also blocks `keepassxc`. `listTargets` omits denied targets, and `launch_app` refuses a denied package before the app can open. `extractSensitiveMaskRects` returns every password or sensitive control box padded by `privacy.maskPaddingPx` and clamped to the target bounds; a provider masks these rectangles in every image it returns.

## Risk and approval

`evaluateActionRisk` is deterministic and yields `L1-low-risk` or `L2-high-risk` with a `ruleId`; the complete rule table lives in the package README. External drift between the planned snapshot and the screen, every Tier 2 and Tier 3 action, reserved mobile actions, closing a window, an unresolved control, a password or sensitive control, a high-risk application, and a high-risk keyword each force `L2-high-risk`; with `risk.autoApproveLowRisk` disabled every action requires approval.

`act` checks the request's planned `steeringEpoch` before approval and again immediately before dispatch, so a superseded plan fails with `DEVICE_SUPERSEDED_EPOCH` without prompting. High-risk actions register a `PendingApprovalContext` under the tool `callId`, carrying the redacted `previewAttachment` when supplied, and call `ctx.approval` with a bilingual four-part `displayReason`: the target app and window, the exact human action, the triggered rule with its consequence, and the control mode including the double-Esc hardware kill switch for foreground input. A value typed into a password or sensitive control is redacted from that copy, and the device-state XML omits the `state` attribute of password nodes. Unloading or replacing `ctx.approval` aborts every in-flight and queued approval. Each finished action emits `device-control/action` with a `DeviceActionAuditRecord` carrying the risk level, rule, decision, control mode, and steering epoch.

## Feedback planning

`computeTreeDiff` reports added, removed, and changed controls between the baseline and the post-action snapshot. `selectFeedbackTier` then picks the volume the model receives: `L0` tree-only XML when every dirty visual box maps to a changed control, `L1` tree plus an ROI strip for off-tree local changes, `L2` fresh tree plus an anchor image for large changes, external drift, or a sparse tree, and `L3` a full refresh when the caller asks for it. `renderDeviceStateXml` and `renderActionFeedbackXml` produce compact ASCII XML with `coord="norm1000"` coordinates and `untrusted_screen_text="escaped"` marking; names and attribute text are entity-escaped and surrogate-safely truncated.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdevicecontrol--devicecontrolservice"></a>

### `ctx.deviceControl` — `DeviceControlService`

Provider-neutral device-control gateway (`ctx.deviceControl`). Providers register through DeviceControlService.registerProvider; every read and write passes the privacy deny-list, and every write passes the risk gate before dispatch.

```ts cordis-catalog
/**
 * Reserve one device identity until the contribution is disposed; a second registration of the
 * identity fails, including while the first is closing.
 * @param provider - provider implementation that owns its device resources.
 * @returns the effect disposer that releases this exact registration.
 */
registerProvider(provider: DeviceProvider): () => Promise<void>

/**
 * Report every registered provider with its display name and capabilities.
 * @returns the registered devices in registration order.
 */
listDevices(): readonly DeviceSummary[]

/**
 * Move an Agent to the next steering epoch; actions planned under earlier epochs are superseded.
 * Providers with an `interrupt` hook stop in-flight work for the superseded epoch.
 * @param agent - Agent whose steering changed, such as by a new user instruction.
 * @param reason - human-readable interruption reason forwarded to providers.
 * @returns the new epoch.
 */
advanceSteeringEpoch(agent: Agent, reason: string): SteeringEpoch

/**
 * Read an Agent's current steering epoch.
 * @param agent - Agent to read.
 * @returns the current epoch; `0` before the first advance.
 */
currentSteeringEpoch(agent: Agent): SteeringEpoch

/**
 * List the addressable targets of one device, omitting targets the privacy deny-list blocks.
 * @param deviceId - registered device.
 * @param signal - caller cancellation.
 * @returns allowed targets in provider order.
 */
async listTargets(deviceId: DeviceId, signal: AbortSignal): Promise<readonly DeviceTarget[]>

/**
 * Capture a UI tree snapshot after the privacy check and render it as model-visible XML.
 * @param request - device and target to inspect.
 * @param signal - caller cancellation.
 * @returns the snapshot, its XML, and the rectangles to mask in any image of the target.
 */
async inspect(request: DeviceInspectRequest, signal: AbortSignal): Promise<DeviceInspectResult>

/**
 * Capture one redacted image of a target after the privacy check; the provider applies the masks.
 * @param request - device and target to capture.
 * @param signal - caller cancellation.
 * @returns the persisted redacted image.
 */
async capture(request: DeviceCaptureRequest, signal: AbortSignal): Promise<DeviceCaptureResult>

/**
 * Observe a target without producing model-visible output; the privacy check still applies.
 * @param request - device and target to observe.
 * @param signal - caller cancellation.
 * @returns the shadow observation.
 */
async observeShadow(request: DeviceShadowRequest, signal: AbortSignal): Promise<ShadowObservation>

/**
 * The approval context registered for a pending high-risk action.
 * @param callId - tool call that requested the action.
 * @returns the context while the action waits for a decision; `undefined` otherwise.
 */
pendingApprovalOf(callId: DeviceExecContext['callId']): PendingApprovalContext | undefined

/**
 * Perform one action: require mutations to be enabled, pass the privacy deny-list and the risk
 * gate, obtain a human decision for high-risk actions, re-check the steering epoch before and
 * after that decision, dispatch to the provider, plan L0–L3 feedback, and emit the audit record.
 * @param request - target, planned snapshot, action, optional baseline, optional planned steering epoch
 *   and approval preview, and explicit feedback overrides.
 * @param exec - owning Agent, tool call, tool name, and caller cancellation.
 * @returns the canonical result with the model-visible feedback XML.
 */
async act(request: DeviceActRequest, exec: DeviceExecContext): Promise<DeviceActResult>
```

Types: [Agent](core.md)

Source: [`packages/device-control/device-control/src/index.ts`](../../packages/device-control/device-control/src/index.ts)

<a id="device-control-events"></a>

### `device-control/*` events

<a id="device-controlaction--parallel"></a>

#### `device-control/action` — parallel

One device action finished through the gateway, whether approved automatically or by a human. Listeners receive the durable audit record; a listener failure is logged and does not undo the action.

```ts cordis-catalog
/**
 * One device action finished through the gateway, whether approved automatically or by a
 * human. Listeners receive the durable audit record; a listener failure is logged and does
 * not undo the action.
 * @param record - audit facts of the finished action.
 * @mode parallel
 */
'device-control/action'(record: DeviceActionAuditRecord): void
```

Source: [`packages/device-control/device-control/src/index.ts`](../../packages/device-control/device-control/src/index.ts)
<!-- END GENERATED cordis-surface -->
