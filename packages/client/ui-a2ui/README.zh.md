---
description: "原生 A2UI 客户端渲染器：对话卡片、右侧工作台标签页、a2ui Markdown 围栏预览、通用设置行，以及 29 个组件的界面视图。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-a2ui

[English](README.md) | 中文

## 概述

同一份由智能体编写的交互界面会在三处渲染，并共享同一份本地状态：对话记录内联、停靠到右侧工作台，以及作为已落定的 `a2ui` Markdown 围栏的实时预览。通用设置行让所有界面在标准交互卡片与紧凑摘要之间切换。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Web bundle 会挂载本插件，无需任何配置。它注册 `a2ui` 词典、`a2ui-surface` 会话节点、带键的对话渲染器、右侧工作台标签类型及其正文与标题、`a2ui` Markdown 围栏层，以及通用设置行。

### 内联卡片、工作台标签页与围栏预览

对话卡片在智能体创建界面之处绘制它。其标题栏把界面弹出到右侧工作台或浮动面板，随后卡片以紧凑条带代替它，并可把它带回对话。停靠的标签页绘制同一份界面，并从自己的标题栏把它带回对话。已落定的 `a2ui` 围栏渲染为实时预览；文档仍在流式输出，或正文不是有效界面时，围栏保持源码。

### 简单模式

通用设置行让所有界面在标准交互卡片与数据模型标量成员的紧凑摘要之间切换。单个界面可以在本地覆盖该偏好，并再回到它。

### 动作

`event` 动作连同用户尚未提交的编辑一起派发到所属会话。被拒绝的派发会保留这些编辑并显示可关闭的本地化提示，已关闭的界面以只读方式绘制。围栏预览没有可派发的界面，因此对 event 动作回以同样安静的提示。

<a id="understand-the-implementation"></a>
## 理解实现

### 源码结构

`src/index.ts` 是配置设置呈现方式的 Host 入口。`src/client/index.ts` 注册所有浏览器侧座位。`src/client/renderer/` 持有界面外壳、组件渲染器、表格、图表与渲染上下文。`src/client/surface-store.ts` 持有同一界面每种呈现方式读取的本地状态。

### 组件目录

内置目录渲染 29 种组件类型：布局族（Column、Row、Grid、Card、Section、Divider、Tabs、Modal、List）、展示族（Text、Markdown、Badge、Metric、Progress、Status、Table、Chart、Code、Diff、Json、Callout）与交互族（Button、TextField、NumberField、Slider、CheckBox、Switch、ChoicePicker、DateTimeInput）。每个组件读取同一数据模型、针对它求值动态值，并通过共享 store 写入编辑。

### 每个界面一份 store

对话卡片、工作台标签页与围栏预览读取同一会话内按界面身份索引的一个 store 条目，因此未提交的编辑、停靠位置、简单模式覆盖、选中的标签页以及表格的排序与搜索在各呈现方式之间保持一致。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [A2UI 协议库](../../util/a2ui-protocol/README.zh.md) —— 每个组件读取的编译器、指针引擎与表达式求值器。
- [a2ui 接缝](../../interaction/a2ui/README.zh.md) —— 本包渲染的持久界面投影与动作派发。
- [tool-a2ui](../../interaction/tool-a2ui/README.zh.md) —— 创建并更新界面的模型侧工具。
- [客户端分组索引](../README.zh.md) —— 本插件注册进入的浏览器包。

-----

<a id="model-experience"></a>
## 模型体验

间接影响模型体验：本包在 Web 客户端呈现 `dsh-tool-a2ui` 所拥有的模型可见 schema 与结果。

#### KV Cache 影响

不会直接失效；模型可见的工具调用与结果由 `dsh-tool-a2ui` 拥有，被派发的动作以该工具转向的用户消息形式到达模型。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **围栏预览无法到达智能体** —— `a2ui` 围栏没有 Host 界面，因此其中的 event 动作只会回以本地化提示，而不会派发。
- **未提交的编辑不会跨修订版保留** —— 服务端发布新修订版时，呈现方式持有的编辑会被丢弃而不是重放。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
