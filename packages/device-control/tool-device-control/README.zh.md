---
description: "在 ctx.deviceControl 上提供四个面向模型的工具（device_list、device_inspect、device_capture、device_act），支持图像模态准入与 L0-L3 反馈渲染。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-device-control

[English](README.md) | 中文

## 概述

将此插件与 [`@deepseek-ai/dsh-device-control`](../device-control/README.zh.md) 及设备提供方并列挂载，为模型提供四个前缀稳定的工具：`device_list`、`device_inspect`、`device_capture` 和 `device_act`。它在截图前执行模型图像模态准入检查，按 Agent 维护基线快照以防止伪造目标或审批标记，并在 `L0` 纯树反馈中省略图像块。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

此插件无配置项；在同时具备 `ctx.tools` 与 `ctx.deviceControl` 的上下文中直接挂载。

```yaml
- name: '@deepseek-ai/dsh-device-control'
  config:
    enableMutations: true
- name: '@deepseek-ai/dsh-device-win32'
- name: '@deepseek-ai/dsh-tool-device-control'
```

- `device_list` 在省略 `deviceId` 时返回已注册设备及能力，传入 `deviceId` 时返回经过隐私过滤的目标列表。
- `device_inspect` 采集目标无障碍树，为调用方 Agent 缓存基线快照，并渲染 `<device_state>` XML。
- `device_capture` 在捕获脱敏图像附件前通过 `ctx.llm` 检查当前模型的 `inputModalities` 是否包含 `'image'`。
- `device_act` 校验封闭的 `DeviceAction` Schema，核对调用方 Agent 缓存的 `snapshotId`，调用 `ctx.deviceControl.act`，用 `postSnapshot` 更新基线，并渲染 `<action_feedback>` XML 以及仅在 `tier !== 'L0'` 时附加的分段图像块。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

按 Agent 隔离的基线保存在以 `deviceId + '\0' + targetId` 为键的 `WeakMap<Agent, Map<string, BaselineEntry>>` 中。`parseDeviceAction` 严格校验每个封闭的 `DeviceAction` 分支，并以 `ToolArgsError` 拒绝额外的审批或目标字段。全部四个工具均在 `presentCall` 中声明 `card: 'generic'` 以匹配 `@deepseek-ai/dsh-tools`。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [设备控制服务](../device-control/README.zh.md) — 隐私拒绝列表、风险规则、审批文案与 XML 格式。
- [Windows 11 设备提供方](../device-win32/README.zh.md) — 实现 `win32:local` 的本地桌面提供方。
- [工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-device-control) — 四个工具的完整生成 JSON Schema。

-----

<a id="model-experience"></a>
## 模型体验

### 已安装的设备控制工具

#### 模型看到的内容

四个工具以固定名称和 Schema 出现（`device_list`、`device_inspect`、`device_capture`、`device_act`）。`device_inspect` 渲染 `<device_state>` XML；`device_capture` 渲染元数据 JSON 和一个图像块；`device_act` 渲染 `<action_feedback>` XML，在 `L0` 时不含图像块，在 `L1`-`L3` 时附带脱敏后的分段图像。文本结果不包含原始 base64 图像数据。

#### Token 影响

只保留四个紧凑工具可避免 GUI 操作造成工具列表膨胀。`L0` 省略图像可在树差异完全覆盖变化时节省视觉 token 成本。

#### KV 缓存影响

四个工具定义不随提供方或写入开关变化，因此在会话间保持工具 Schema 前缀稳定。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- 在同一 Agent 和目标上未先调用 `device_inspect` 就调用 `device_act` 会以 `DEVICE_STALE_SNAPSHOT` 失败。
- 当 `ctx.llm` 缺失或当前模型未声明 `'image'` 输入模态时，`device_capture` 会闭锁失败。
- 专用客户端审批详情卡片留待后续包实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
