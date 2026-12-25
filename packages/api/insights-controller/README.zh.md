---
description: "insights 命名空间的 Remote owner，面向浏览器的用量与费用界面：经 wire 校验的总览、按日列表、上下文检查、舰队谱系与定价目录，并提供类型化失败与按会话访问控制。"
kind: "package-reference"
---

# Insights Controller

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-api-insights-controller` 为展示会话用量与费用的浏览器界面提供生成的 `ctx.remote.insights` 命名空间。它基于 `ctx.sessionInsights` 应答用量与费用总览、按日会话列表、单会话上下文检查、舰队谱系树以及生效的定价目录，在服务运行前校验每个请求，并把每次服务失败转换为类型化的 Remote 错误码。当 insights 服务缺失时该命名空间仍保持注册，并报告如何补全组合。非所有者调用方只能通过 `remoteAccess` 按会话访问两个面向会话的读取。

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

在提供浏览器 insights 界面的 profile 中，把本包作为 Loader entry 挂载到 session 与 settings controller 旁边。Web bundle 在 `cordis.patch.yml` 中把它与 `session-insights` 服务一起挂载；省略该服务的组合仍会得到一个已注册的命名空间，它应答 `insights/unavailable`，因此缺少提供方是一个具名的配置错误，而不是未知端点。

### 方法

| 方法 | 资源 | 返回 |
|---|---|---|
| `getOverview(request?, signal?)` | `global` | 某个报告窗口的用量与费用总览 |
| `getDaySessions(request, signal?)` | `global` | 在某个 UTC 日有请求的会话 |
| `inspectContext(sessionId, options?, signal?)` | `session` | 某个会话的当前上下文构成 |
| `getFleet(sessionId, signal?)` | `session` | 围绕某个会话的谱系树及其汇总 |
| `listPricingCatalog(options?)` | `global` | 实时覆盖之下的生效定价目录 |

请求与结果 DTO 是 session-insights 的客户端类型，从 `@deepseek-ai/dsh-api-insights-controller/types` 再导出；它们的字段由 [`session-insights`](../../session-query/session-insights/README.zh.md) 拥有。

### 校验与失败

每个请求在服务运行前都通过一个 wire schema：日期或范围日期必须是 `YYYY-MM-DD`，`nowMs` 必须是非负整数，`topItemsLimit` 必须是非负整数，`sessionId` 必须是非空字符串，目录覆盖必须是带非负费率的键。违反时应答 `insights/invalid-request` 并附带校验器的 `issues`，且绝不会调用服务。服务失败保留其消息并归入匹配的错误码：派生索引配置为 `openAt: never` 时为 `insights/sqlite-disabled`，窗口颠倒时为 `insights/invalid-request`，会话未知时为带 `sessionId` 的 `insights/session-not-found`，索引无法打开或应答时为 `insights/database-failed`。提供方缺失时应答 `insights/unavailable` 并说明需要补全的组合。其他任何失败，包括任何读取都无法触及的重复贡献者注册，都是 `gateway/internal`；原始错误作为进程内的 `cause` 保留，其余内容不会跨越 wire。

已中止的 `signal` 应答 `gateway/cancelled` 且绝不会到达服务；在服务运行期间 signal 中止的调用应答 `gateway/cancelled` 而不是结果。

### 访问控制

所有者可以调用每个方法。两个面向会话的读取声明 `session` 资源，因此 `remoteAccess` 按会话决定它们：非所有者调用方需要列出 `insights/inspectContext` 或 `insights/getFleet` 的 `session` 绑定，而非字符串或空的 `sessionId` 会在任何策略运行之前以 `resource-invalid` 被拒绝。三个全局读取触及 `global` 资源，需要列出其动作的 `global` 绑定。被拒绝的调用绝不会到达服务。

### 通过 Settings 编辑定价覆盖

`staleAfterDays` 与 `pricingOverrides` 是 `session-insights` Loader entry 的易变 Config 字段，因此浏览器通过 settings 命名空间而不是本命名空间编辑它们：以 `session-insights` entry id 作为 `ns` 调用 `ctx.remote.settings.update`、`replace` 或 `mutate`。settings 服务把值存入 profile patch，Loader 把它重新应用到运行中的服务，因此下一次 `insights.getOverview`、`getDaySessions`、`getFleet` 或 `listPricingCatalog` 调用报告按新价格重算的费用，包括更早的请求。规格 [`insights-pricing-override.host.spec.ts`](tests/insights-pricing-override.host.spec.ts) 在真实的 Loader 树上验证了这条路径。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本 controller 是一个轻量 owner：它不持有状态，也不自行计算任何内容。[`src/index.ts`](src/index.ts) 通过 `TypertRemoteService` 注册命名空间而不注入 `ctx.sessionInsights`，在每次调用时通过 `ctx.get` 解析服务，并让每次读取经过同一个辅助函数，该函数在服务调用前后检查取消并映射失败。`@Remote({ resources: { session: ... } })` 读取器把第一个参数作为 Session 标识交给 Gateway，这正是让按会话决策得以在服务激活任何内容之前完成的原因。[`src/types.ts`](src/types.ts) 把 `insights/*` 错误码合并进 `RemoteErrorDetailsMap` 并再导出客户端 DTO，因此 Client 编译面只需要本包的 `./types` 与 `./remote` 导出。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Session insights](../../session-query/session-insights/README.zh.md)——命名空间背后的服务：查询、定价层级与贡献者接缝。
- [Settings controller](../settings-controller/README.zh.md)——编辑 `session-insights` entry 易变字段的命名空间。
- [Remote access](../remote-access/README.zh.md)——决定非所有者调用的角色、绑定与策略。
- [Gateway](../gateway/README.zh.md)——Remote 调用、取消与失败如何在 Client 与 Host 之间传递。

-----

<a id="model-experience"></a>
## 模型体验

无，因为 insights 命名空间读取派生的会话统计，并且不注册任何提示词、工具或会话事件。

#### KV Cache 影响

无；应答一次 insights 调用不会发送任何模型请求，也不会改变任何已在途的请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制界定了本包何时不适用。它们是当前包的约束。

- **只读命名空间**——定价覆盖通过 settings 命名空间编辑，而不是这里；本包不暴露任何写入方法。
- **无流也无缓存**——每次调用都会重新运行服务查询；本 controller 不保留结果缓存，也不转发变更事件。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
