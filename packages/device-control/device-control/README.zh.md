---
description: "设备控制网关，用于让模型通过已注册的提供方检查并操作 Windows 11 或预留的移动端目标，并提供隐私筛查、风险分级审批与紧凑 XML 反馈。"
kind: "package-reference"
---

# @deepseek-ai/dsh-device-control

[English](README.md) | 中文

## 概述

挂载此服务，让模型通过一个已注册的提供方检查并操作设备。每次读写都会经过可配置的隐私拒绝列表，每次写入都会经过确定性的风险分级，高风险动作会在提供方执行之前等待人工决定并附带双语说明。服务返回紧凑 XML，并规划模型收到的视觉反馈量。它不注册任何工具，也不附带提供方。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 Cordis 组合中将此服务与提供方插件一起挂载；提供方注入 `deviceControl` 并调用 `ctx.deviceControl.registerProvider(provider)`。

### 何时选择

当部署需要带有宿主强制隐私与审批的模型驱动桌面或移动端控制时，选择本包。若任务只需要 Office 文档、剪贴板访问或系统查询，请避免使用；这些由 [`windows-desktop`](../../connector/windows-desktop/README.zh.md) 负责。读取无需 `ctx.approval` 即可工作；写入在高风险动作时需要它，缺失时会以失败关闭。

### 最小配置

变更操作默认禁用；请显式启用。其余字段均有默认值。

```yaml
- name: '@deepseek-ai/dsh-device-control'
  config:
    enableMutations: true
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enableMutations` | `false` | 允许设备动作；高风险动作仍需审批 |
| `privacy.blockedApps` | `1password`、`bitwarden`、`keepass`、`keepassxc`、`credentialuibroker`、`consent`、`lockapp` | 网关拒绝的应用标识符；以不区分大小写的子串方式匹配 |
| `privacy.blockedWindowClasses` | `Credential Dialog Xaml Host`、`Windows.UI.Core.CoreWindow.CredentialUI` | 网关拒绝的 Win32 窗口类 |
| `privacy.blockedPackages` | `banking`、`authenticator`、`passwordmanager`、`password.manager`、`1password`、`bitwarden`、`keepass` | 网关拒绝的移动端包名模式，包括 `launch_app` |
| `privacy.maskPaddingPx` | `4` | 每个密码或敏感控件在遮蔽前的外扩像素，`0..64` |
| `risk.autoApproveLowRisk` | `true` | 自动批准低风险语义动作；`false` 会将每个动作转交人工 |
| `risk.highRiskKeywordsEn` | `pay`、`transfer`、`checkout`、`delete`、`remove`、`format`、`send`、`publish`、`submit`、`install`、`uninstall`、`grant`、`sign out` | 将语义动作提升为高风险的英文关键词 |
| `risk.highRiskKeywordsZh` | `支付`、`付款`、`转账`、`下单`、`购买`、`删除`、`清空`、`格式化`、`发送`、`发布`、`提交`、`安装`、`卸载`、`授权`、`退出`、`修改密码` | 将语义动作提升为高风险的中文关键词 |
| `risk.highRiskApps` | 消息、邮件、浏览器、终端、设置与资源管理器可执行文件 | 语义动作始终需要审批的应用 |
| `burst.quietMs` | `250` | 提前结束突发观测的无变化毫秒数；必须短于 `maxObserveMs` |
| `burst.maxObserveMs` | `1200` | 动作之后最长的突发观测时间 |
| `burst.minKeyframeGapMs` | `150` | 两个 recorded 关键帧之间的最小间隔 |
| `burst.maxKeyframes` | `5` | 一次突发观测记录的关键帧上限 |
| `burst.minDirtyRatio` | `0.0005` | 视为脏帧的最小变化像素比例 |
| `burst.maxAlignedHamming` | `4` | 视为同一帧的感知哈希距离 |
| `feedback.minNamedNodesForTreeOnly` | `1` | 树在没有图像时承载反馈所需的具名非根控件数 |
| `feedback.maxTreeOnlyDirtyPct` | `15` | 当每个脏框都映射到变化控件时，仍允许仅树反馈的变化像素百分比 |
| `feedback.fullAnchorDirtyPct` | `55` | 超过此变化像素百分比时反馈需要锚点图像 |
| `feedback.treeDiffCoverTolerancePx` | `16` | 变化控件框可以外扩以覆盖脏视觉框的像素数 |
| `feedback.somMaxBadges` | `40` | 一张反馈图像携带的编号徽标上限 |
| `feedback.maxTextChars` | `32768` | 模型可见 XML 中任何文本字段的最大字符数 |

无效的挂载会在加载时以 `DEVICE_INVALID_ARGS` 失败：空列表项、`quietMs` 不短于 `maxObserveMs`，或 `maxTreeOnlyDirtyPct` 高于 `fullAnchorDirtyPct`。

### 提供方注册

提供方实现 `DeviceProvider`：`deviceId`、`displayName`、`capabilities`、`listTargets`、`inspectTree`、`capture`、`act`、`observeShadow` 以及可选的 `interrupt(reason)`。注册会保留设备标识直到返回的释放函数运行；重复注册同一标识会抛出错误，提供方插件卸载会释放其标识。提供方从 `ctx.deviceControl.config` 读取突发观测与反馈预算。

### 读取

`listDevices()` 报告已注册的提供方。`listTargets(deviceId, signal)` 会省略被拒绝的目标。`inspect({ deviceId, targetId }, signal)` 返回快照、其 `<device_state>` XML，以及提供方在任何图像中必须遮蔽的 `sensitiveMaskRects`。`capture` 返回一张脱敏图像，`observeShadow` 返回不含模型可见输出的变化摘要；两者都会先应用拒绝列表。

### 动作

调用 `act({ deviceId, target, snapshotId, action, baseline?, steeringEpoch?, previewAttachment?, explicitVisual?, explicitSom? }, { agent, callId, toolName, signal })`。服务检查 `enableMutations`，应用拒绝列表，针对 `baseline` 评估风险，并对 `L2-high-risk` 在 `ctx.approval` 决定期间于 `callId` 下注册一个 `PendingApprovalContext`（可通过 `pendingApprovalOf` 读取，并在提供时携带 `previewAttachment`）。`advanceSteeringEpoch(agent, reason)` 会取代在更早 epoch 下制定的所有计划；请将计划时的 epoch 作为 `steeringEpoch` 传入，这样已被取代的排队动作会在任何提示之前以 `DEVICE_SUPERSEDED_EPOCH` 失败，而在审批期间 epoch 发生变化的动作也会在派发前以同样方式失败。每个完成的动作都会发出带有 `DeviceActionAuditRecord` 的 `device-control/action`，并返回反馈层级、`<action_feedback>` XML、树差异、视觉观测与脱敏的分段图像。

#### 风险规则表

`evaluateActionRisk` 返回首个匹配的规则；除 `semantic-safe` 外的每个规则都给出 `L2-high-risk`。

| 顺序 | 条件 | 规则 |
|---|---|---|
| 1 | 快照连续性为 `external_drift_detected` | `external-drift` |
| 2 | `post_click` | `tier2-bounded-message` |
| 3 | `pointer_click`、`pointer_drag`、`pointer_scroll`、`key_combo`、`type_text` | `tier3-foreground-input` |
| 4 | `launch_app` | `mobile-launch-app` |
| 5 | `touch_tap`、`touch_swipe`、`touch_long_press` | `mobile-gesture-unverified` |
| 6 | `device_key` | `mobile-device-key` |
| 7 | `window_op` 且 `op: 'close'` | `window-close` |
| 8 | `invoke`、`set_value`、`toggle` 或 `select` 寻址的节点或项不在快照中 | `unresolved-control` |
| 9 | 同样的动作寻址密码或敏感控件或项；输入的值会从提示中脱敏 | `sensitive-control` |
| 10 | 同样的动作以 `risk.highRiskApps` 应用为目标；三个字符及以下的条目仅匹配整个标识符或某个点号分隔的段 | `high-risk-app` |
| 11 | 同样的动作在节点名称、祖先名称、窗口标题或 `set_value` 文本中命中关键词 | `high-risk-keyword` |
| 12 | `risk.autoApproveLowRisk` 为 `false` | `manual-approval-policy` |
| 13 | `scroll`、`expand_collapse`、其他 `window_op` 值以及未命中的语义动作 | `semantic-safe`（`L1-low-risk`） |

审批文案包含中英文四个部分：目标应用与窗口、确切的人类动作、触发的规则及其后果，以及控制模式。前台输入会说明连按两次 Esc 可停止。输入到密码或敏感控件中的值会显示为 `[redacted secret]`，因此持久化的 `approval/asked` 事件永远不会携带机密内容。

#### 反馈层级

| 层级 | 条件 | 图像 |
|---|---|---|
| `L0` | 连续性为 `aligned`，脏像素百分比不高于 `maxTreeOnlyDirtyPct`，且每个脏框都位于按 `treeDiffCoverTolerancePx` 外扩后的变化控件框内 | 无 |
| `L1` | 脏像素百分比不高于 `fullAnchorDirtyPct` 且 `L0` 条件不满足 | ROI 条带 |
| `L2` | 外部漂移、具名控件少于 `minNamedNodesForTreeOnly`，或脏像素百分比高于 `fullAnchorDirtyPct` | 锚点图像 |
| `L3` | `explicitVisual: 'full'` 或 `explicitSom: false` | 完整刷新 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

服务维护三份状态：以 `DeviceId` 为键的已注册提供方 `Map`、以 `Agent` 为键的 steering epoch `WeakMap`，以及以 `ToolCallId` 为键的待审批上下文 `Map`。提供方注册与审批依赖都是限定在服务范围内的 Cordis effect，因此提供方插件或 `ctx.approval` 卸载时，会通过每个依赖代际一个的 `AbortController` 释放其注册或中止所有进行中的审批。

风险评估是目标、动作、计划快照、连续性与已解析设置的纯函数；它从不读取模型提供的标志。控制模式跟随动作族：语义动作通过辅助功能树在后台运行，`post_click` 通过窗口消息运行，指针与键盘动作在前台运行，移动端动作在虚拟或主显示屏上运行。

XML 渲染会转义 `&`、`<`、`>` 以及属性中的引号，移除 NUL，规范化换行，并在不拆分代理对的前提下截断。仅作布局用途的 `custom` 包装节点会在渲染前折叠，其后代会被重新挂到最近的保留祖先之下。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [设备控制子系统](../../../docs/subsystems/device-control.zh.md) — 词汇与网关规则，附生成的 Cordis API。
- [审批子系统](../../../docs/subsystems/approval.zh.md) — 高风险设备动作背后的请求与结果词汇。
- [设备控制组地图](../README.zh.md) — 本包在组中的角色。
- [Windows 桌面连接器](../../connector/windows-desktop/README.zh.md) — 本网关旨在替换其 GUI 控制路径的现有 Windows 访问插件。

-----

<a id="model-experience"></a>
## 模型体验

### 设备状态与动作反馈 XML

#### 模型看到什么

返回此服务 XML 的工具消费者，会在每次检查时向模型提供一个 `<device_state>` 元素，并在每个动作后提供一个 `<action_feedback>` 元素。控件名称被标记为不受信任的屏幕文本，坐标使用目标的 `norm1000` 千分比，密码字段仅以已遮蔽条目的形式出现。

##### 设备状态

```markdown
<device_state coord="norm1000" untrusted_screen_text="escaped" kind="windows-desktop" app="Notepad" window="Untitled - Notepad" seam="aligned" snapshot="snap-1" nodes="2">
<ui_tree>
<grp id="w" name="Root" box="0,0,1000,1000"/>
<btn id="b" name="Save" box="120,40,80,200" parent="w"/>
</ui_tree>
</device_state>
```

##### 动作反馈

```markdown
<action_feedback tier="L0" action="invoke" result="Invoked &quot;Save&quot;">
<tree_diff changed="1" union="120,40,80,200">
<change kind="state" id="b" role="button" name="Save" box="120,40,80,200"/>
</tree_diff>
<visual segments="0" quiet="true" dirty="0" observed_ms="100"/>
</action_feedback>
```

#### Token 影响

一个控件渲染为包含标识符、名称与框的一行短文本；仅作布局用途的包装节点会被剪除，名称会在 `feedback.maxTextChars` 处截断。仅树的 `L0` 反馈不携带图像，因此可见变化映射到某个控件的动作只需付出差异行与视觉摘要的代价。

#### KV 缓存影响

标识符在同一目标的连续快照之间保持稳定，各行保持固定的属性顺序，因此未变化的控件会产生字节相同的前缀。反馈以新消息的形式到达，而不是改写先前的设备状态，并且图像附件在 `L0` 时会被省略，这使得先前的前缀可被复用，并将 KV 缓存中断限制在携带新图像的那条消息。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- 本包不附带任何提供方；Windows 11 提供方、工具消费者与审批详情卡片是独立的包。
- 移动端种类、元数据与动作是没有运行时提供方的预留词汇；由于尚不存在语义校验，每个移动端手势都需要审批。
- 审计记录随动作结果与 `device-control/action` 事件传递；持久化的 Session 事件推迟到负责持久化它的消费者落地之后再添加。
- 风险关键词在两种语言中均按子串匹配，因此名为“Payment settings”的控件需要审批，而“Save”不需要；请按部署细化这些列表。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
