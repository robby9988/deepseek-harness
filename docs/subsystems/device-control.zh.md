# 设备控制

[English](device-control.md) | 中文

设备控制让模型通过一个与设备无关的网关检查并操作 Windows 11 桌面，或预留的 Android 与 iOS 目标。DSH 拥有隐私拒绝列表、风险分级、审批流程、反馈规划与审计记录；提供方拥有 [`ctx.deviceControl`](../../packages/device-control/device-control/README.zh.md) 背后的平台机制。

## 词汇

每个标识符都是带品牌的字符串：`DeviceId` 标识一台已注册设备，`TargetId` 标识一个可寻址的窗口、虚拟显示屏或活动，`SnapshotId` 标识一份 UI 树快照，`SegmentId` 标识一个突发观测片段，`ActionId` 标识一次已派发的动作。`DeviceTarget` 携带应用标识符、显示名称、以物理像素表示的边界、DPI 缩放、前台标志，以及可选的 `win32`（以十进制或 `0x` 十六进制字符串表示的 `windowHandle`、`processId`、`windowClass`、包含用于表示无法读取级别的 `unknown` 的 `integrityLevel`、`aumid`）或预留的 `mobile`（`packageName`、`activityName`、`displayId`、`isVirtualDisplay`、`screenLocked`）元数据。

`UiTreeSnapshot` 保存以快照内唯一的 `shortId` 寻址的 `UiNode` 条目。每个节点携带 `SemanticRole`、它支持的交互 `patterns`、`password` 与 `sensitive` 标志、以目标千分比（`0..1000`）表示的 `normBox` 及其对应的 `physicalBox`、`state` 字符串，以及产生它的 `source`（`uia`、`ax`、`ocr` 或 `visual`）。`seamContinuity` 报告连续快照是否对齐：`initial`、`aligned` 或 `external_drift_detected`。

`DeviceAction` 是一个封闭联合类型。第一层语义动作（`invoke`、`set_value`、`toggle`、`select`、`expand_collapse`、`scroll`、`window_op`）通过 `shortId` 寻址节点。第二层（`post_click`）发送有界的窗口消息。第三层（`pointer_click`、`pointer_drag`、`pointer_scroll`、`key_combo`、`type_text`）在前台接管物理指针或键盘。`touch_tap`、`touch_swipe`、`touch_long_press`、`device_key` 与 `launch_app` 为移动端提供方预留。

## 隐私网关

宿主代码在每次读写之前应用拒绝列表；模型输入从不携带审批标志。`privacy.blockedApps`、`privacy.blockedWindowClasses` 与 `privacy.blockedPackages` 以不区分大小写的子串方式匹配 `appIdentifier`、`win32.windowClass`、`win32.aumid` 与 `mobile.packageName`，因此 `keepass` 同样会拦截 `keepassxc`。`listTargets` 会省略被拒绝的目标，`launch_app` 会在应用打开之前拒绝被拒绝的包名。`extractSensitiveMaskRects` 返回每个密码或敏感控件按 `privacy.maskPaddingPx` 外扩并裁剪到目标边界后的矩形；提供方必须在它返回的每张图像中遮蔽这些矩形。

## 风险与审批

`evaluateActionRisk` 是确定性的，会结合 `ruleId` 给出 `L1-low-risk` 或 `L2-high-risk`；完整的规则表位于包 README。计划快照与屏幕之间出现外部漂移、所有第二层与第三层动作、预留的移动端动作、关闭窗口、无法解析的控件、密码或敏感控件、高风险应用以及高风险关键词都会强制给出 `L2-high-risk`；当 `risk.autoApproveLowRisk` 被关闭时，每个动作都需要审批。

`act` 在审批之前检查请求中计划的 `steeringEpoch`，并在派发之前再次立即检查，因此被取代的计划会以 `DEVICE_SUPERSEDED_EPOCH` 失败而不会发出提示。高风险动作会在工具 `callId` 下注册一个 `PendingApprovalContext`（在提供时携带脱敏的 `previewAttachment`），并携带双语四要素 `displayReason` 调用 `ctx.approval`：目标应用与窗口、确切的人类动作、触发的规则及其后果，以及控制模式（前台输入包含双击 Esc 硬件急停）。输入到密码或敏感控件中的值会从该文案中脱敏，设备状态 XML 也会省略密码节点的 `state` 属性。卸载或替换 `ctx.approval` 会中止所有进行中和排队的审批。每个完成的动作都会发出 `device-control/action`，其 `DeviceActionAuditRecord` 携带风险级别、规则、决定、控制模式与 steering epoch。

## 反馈规划

`computeTreeDiff` 报告基线快照与动作后快照之间新增、移除和发生变化的控件。随后 `selectFeedbackTier` 选择模型收到的反馈量：当每个脏视觉框都映射到某个变化控件时为 `L0` 仅树 XML；树外局部变化为 `L1` 树加 ROI 条带；大范围变化、外部漂移或稀疏树为 `L2` 新树加锚点图像；调用方要求时为 `L3` 完整刷新。`renderDeviceStateXml` 与 `renderActionFeedbackXml` 生成带有 `coord="norm1000"` 坐标和 `untrusted_screen_text="escaped"` 标记的紧凑 ASCII XML；名称与属性文本经过实体转义并以代理对安全的方式截断。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [Agent](core.zh.md)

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
