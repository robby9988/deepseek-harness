---
description: "基于 A2UI 界面能力的模型侧 render_ui 与 update_ui 工具，面向组合或调试智能体界面功能的用户与维护者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-a2ui

[English](README.md) | 中文

## 概述

`render_ui` 在对话中渲染一个可交互界面，并可挂起本次调用直到用户触发动作；`update_ui` 修改或关闭会话中已保留的界面。两者都通过 `ctx.a2ui` 读写，由浏览器客户端渲染界面并把动作回传给智能体。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

当模型需要收集输入、确认方案或展示用户可操作的结构化结果时，与 `ctx.a2ui` 一起组合本插件。没有 A2UI 能力时这两个工具不会注册。

随附的 Web 预设把该插件挂在 `tool-ask-user` 旁边。若要调整等待上限或未指定时的默认位置，可设置该行的 `config`：

```yaml
- id: tool-a2ui
  name: '@deepseek-ai/dsh-tool-a2ui'
  config:
    maxWaitTimeoutSeconds: 300
    defaultPlacement: inline
```

这是插件行，不是顶层 `--patch` 条目。`maxWaitTimeoutSeconds` 约束等待型 `render_ui` 调用的 `timeoutSeconds` 参数，`defaultPlacement` 提供模型未指定时的位置。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<a id="understand-the-implementation/source-map"></a>
### 源码结构

`src/index.ts` 包含整个包：Cordis 行、两个 `defineTool` 定义以及构造它们的两个工厂函数。`src/model-input.ts` 把模型提交的界面 JSON 读成接缝接受的编译输入。

<a id="understand-the-implementation/consumer-role"></a>
### 消费方角色

本包是 `ctx.a2ui` 能力接缝的消费方。它负责模型侧工具 schema、参数边界、提交界面的结构化读取，以及把被拒绝的界面转换成模型可修正的参数错误；接缝负责编译、持久投影与前台等待。

<a id="understand-the-implementation/result-rendering"></a>
### 结果渲染

每个工具都声明规范输出 schema、单行 Native 渲染以及有界的展示元数据。等待型 `render_ui` 调用返回已派发的动作、pending 结果或已渲染的界面。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-a2ui) —— 生成的 `render_ui` 与 `update_ui` schema。
- [a2ui 包](../a2ui/README.zh.md) —— 这两个工具消费的能力接缝。
- [交互分组索引](../README.zh.md) —— 相邻的审批与提问界面。

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

工具目录记录了 [`render_ui` 与 `update_ui` 的 schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-a2ui)。模型选择界面 id、标题，以及嵌套 `tree` 或扁平的 `root` 加 `components`；`waitForAction` 与 `timeoutSeconds` 追加前台等待。更新调用至少提交一项改动或 `close`。

#### Token effect

在工具可见的每次请求上产生固定的 schema 开销。

#### KV Cache effect

在定义与可见性不变期间前缀稳定。插件生命周期或作用域限制可能使这些 schema 的复用失效。

### Tool-call history and result

#### What the model sees

不等待的调用返回 `{"status":"rendered","surfaceId":"<id>","placement":"<placement>","componentCount":<n>}`。等待型调用返回同样的字段，`status` 为 `action` 并附带紧凑 JSON 的已派发动作，窗口关闭时 `status` 为 `pending`。更新调用返回 `{"status":"updated","surfaceId":"<id>","revision":<n>,"componentCount":<n>}` 或 `{"status":"closed","surfaceId":"<id>"}`。被拒绝的界面按每个被拒绝的属性返回一条参数违规，读取器无法成形的成员按其路径返回一条参数违规。

#### Token effect

参数随组件树与数据模型增长；结果保持单行加上已派发的动作。

#### KV Cache effect

只追加：调用与结果只进入历史一次。不等待渲染的界面在用户动作前不再追加内容，之后的动作以独立的用户消息到达。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- 等待超时的调用会让界面保持 active，因此之后的动作以普通用户消息而非本次调用的结果到达模型。
- 没有活跃智能体的调用会以不可用上下文失败；没有无界面渲染的回退路径。

<a id="dev-note"></a>
### 开发备注

修改 schema 或参数边界后运行 `pnpm run test packages/interaction/tool-a2ui`；本包自带的规格在真实注册表上端到端覆盖两个工具。
