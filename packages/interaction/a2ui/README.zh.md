---
description: "ctx.a2ui 界面能力接缝：组件目录注册表、持久会话投影，以及模型侧工具与浏览器客户端经由它派发的写入。"
kind: "package-reference"
---

# @deepseek-ai/dsh-a2ui

[English](README.md) | 中文

## Summary

`ctx.a2ui` 拥有声明式界面能力：已注册的组件目录、向每个客户端暴露全部保留界面的持久会话投影，以及渲染、更新、关闭界面与向界面派发动作的写入。`@deepseek-ai/dsh-tool-a2ui` 中的模型侧工具与浏览器客户端都经由它工作。

## Table of Contents

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在存在会话的位置挂载该服务。它向 `ctx.sessionProjections` 注册自己的投影，并在缺少该注册表时仍可用于目录读取。

```yaml
- id: a2ui
  name: '@deepseek-ai/dsh-a2ui'
  config:
    maxSurfacesPerSession: 64
    defaultWaitTimeoutSeconds: 120
```

`ctx.a2ui.createSurface`、`updateSurface` 与 `deleteSurface` 写入 `a2ui/create`、`a2ui/update` 与 `a2ui/delete` 会话事件。`ctx.a2ui.awaitAction` 挂起前台等待，直到用户动作、等待窗口关闭或调用方信号中止。`ctx.a2ui.dispatchAction` 先提交用户的数据模型改动，再结算等待或把动作注入正在进行的回合。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<a id="understand-the-implementation/source-map"></a>
### 源码结构

`src/index.ts` 包含 Service Definition、目录注册表、前台等待与 Remote 派发。`src/projection.ts` 包含纯界面折叠与会话投影。`src/types.ts` 包含客户端安全的界面、动作与事件词汇表。

<a id="understand-the-implementation/service-roles"></a>
### 服务角色

本包是界面接缝的 Service Definition 与提供方。`@deepseek-ai/dsh-tool-a2ui` 是它的模型侧消费方，浏览器客户端通过 Remote 边界消费同一投影。

<a id="understand-the-implementation/projection"></a>
### 投影

投影折叠 `a2ui/*` 事件、回合与步骤位置，以及创建等待态界面的那次调用的持久结果。仅位置变化时复用同一界面视图，因此不会产生客户端发布。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [tool-a2ui 包](../tool-a2ui/README.zh.md) —— 基于本接缝的模型侧工具。
- [A2UI 协议库](../../util/a2ui-protocol/README.zh.md) —— 编译器、指针引擎与表达式求值器。
- [交互分组索引](../README.zh.md) —— 相邻的审批与提问界面。

-----

<a id="model-experience"></a>
## Model Experience

### Dispatched action message

#### What the model sees

已渲染的界面本身不向模型上下文添加内容。当用户触发动作且没有前台等待结算该调用时，接缝会注入一条用户消息，其来源为 `a2ui-action`，文本为紧凑 JSON `{"kind":"a2ui_user_action","context":{…}}`；界面 id、动作名与来源组件随消息来源携带。

#### Token effect

每次派发动作产生一条用户消息，随渲染器求得的上下文增长。

#### KV Cache effect

只追加：注入的消息在其后的界面事件之后进入下一次请求，因此更早的请求保持前缀稳定。

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **本包不提供浏览器渲染器** —— 本包拥有接缝、投影与 Remote 派发；由客户端渲染它投影出的界面。
- **写入依赖投影** —— 没有 `ctx.sessionProjections` 的上下文仍可读取目录，但界面写入会以 `PROJECTION_UNAVAILABLE` 失败，而不是记录一个位置。

<a id="dev-note"></a>
### Dev Note

修改折叠或上限后运行 `pnpm run test packages/interaction/a2ui`；本包规格驱动真实的注册表、投影与智能体注册表。
