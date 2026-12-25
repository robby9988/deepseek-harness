---
description: "设备操控工具调用（`device_list`、`device_inspect`、`device_capture`、`device_act`）与结构化高危审批卡片的 Web 前端呈现。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-device-control

[English](README.md) | 中文

## 概述

`dsh-client-ui-device-control` 在 Chat 对话流中渲染四项设备操控工具调用，并通过共享审批卡片格式化高危 `device_act` 人工审批提示。每条工具行均严格从持久化的调用与结果记录中派生标签、元数据、脱敏图片画廊及结构化 XML 或 JSON 折叠内容，因此历史回放完全确定且不会访问实时设备。在 Web 组合中需与 `ui-tool`、`ui-approval` 及 `ui-attachment` 一同挂载。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Web 组合包会将本插件与 `ui-tool`、`ui-approval` 和 `ui-attachment` 一同挂载。无需额外用户配置；在会话出现设备操控工具调用或待确认的 `device_act` 审批之前，本插件渲染器保持静默。

### 设备操控工具行

键控视图在 `tool.call.toolview` 中认领 `device_list`、`device_inspect`、`device_capture` 与 `device_act`。折叠行遵循共享次级 ToolRow 高度，展示反馈级别（`L0`–`L3`）、高危分类、外部漂移告警、隐私脱敏区域计数与 UI 树节点数等只读状态标签。展开后展示目标与通道元数据、经由共享 `conversation.images.content` 画廊渲染并支持灯箱预览的脱敏截图，以及有高度上限的结构化 XML 或 JSON 输出。折叠摘要永远不会回显 `set_value` 或 `type_text` 中的输入文本。

### 结构化审批卡片

`conversation.composer` 中优先级为 0 的条目会先于通用审批适配器匹配 `toolName` 为 `device_act` 的待处理审批，且不会替换供 Shell 或终端审批使用的 `conversation.approval.detail`。当宿主提供四段编号的双语 `displayReason` 时，适配器将宿主已脱敏的动作描述置于卡片标题，将目标应用与高危原因直接展示在正文说明中，并将操控通道与连按两次 Esc 硬件急停提示挂载到琥珀色风险气泡内。非结构化原因会安全回退为单标题展示。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`/client` 入口仅导出 `apply`、`inject` 与 TypeScript 属性类型。所有展示状态均纯粹从持久化工具切片与宿主提供的 `PendingApproval` 快照派生。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 宿主 Loader 空入口 |
| [`src/client/index.ts`](src/client/index.ts) | 注册词典、四项键控 `tool.call.toolview` 视图以及优先级 0 的 `conversation.composer` 审批适配器 |
| [`src/client/device-model.ts`](src/client/device-model.ts) | 针对工具参数、`presentationMeta`、持久图片附件与四段编号审批文案的纯防御性窄化 |
| [`src/client/DeviceToolRow.tsx`](src/client/DeviceToolRow.tsx) | 带只读 `Tag` 标签、元数据条、`conversation.images.content` 画廊与有界载荷折叠区的紧凑工具行 |
| [`src/client/DeviceApprovalPanel.tsx`](src/client/DeviceApprovalPanel.tsx) | 面向 `device_act` 审批的结构化 `conversation.approval.card` 适配器 |
| [`src/client/locales.ts`](src/client/locales.ts) | `deviceControl` 命名空间下的八语种 UI 词典 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

如需了解周边插槽契约及本包渲染其输出的宿主网关，可阅读以下文档。

- [设备操控子系统](../../../docs/subsystems/device-control.zh.md)——网关架构、隐私脱敏、风险分级与反馈等级。
- [tool-device-control](../../device-control/tool-device-control/README.zh.md)——面向模型的工具定义与持久化的 `presentationMeta` 字段。
- [ui-approval](../ui-approval/README.zh.md)——共享 `conversation.approval.card` 工厂与风险气泡。
- [ui-attachment](../ui-attachment/README.zh.md)——共享 `conversation.images.content` 画廊与灯箱。

-----

<a id="model-experience"></a>
## 模型体验

无。本包仅在浏览器中渲染持久化工具记录与宿主审批提示，不向模型提供任何可见输入。

#### KV Cache 影响

无；本包既不拼装也不发送任何模型请求。

## 已知限制与延期项

<a id="known-limitations-and-deferred-work"></a>

以下限制界定了当前设备操控调用在浏览器侧的展示边界。

- **仅有结果的历史分页会回退为通用行**——`tool.call.toolview` 的键控分发需要当前运行窗口内存在配对的调用头；分页后缺少调用头的结果会回退至通用工具行展示。
- **非结构化审批原因采用单标题展示**——若自定义提供方或策略给出的 `displayReason` 不符合四段编号格式，审批卡片会将其直接作为标题展示，而不合成风险气泡。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
