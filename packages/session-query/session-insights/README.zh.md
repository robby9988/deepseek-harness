---
description: "会话用量与费用总览、按日列表、上下文检查、舰队谱系，以及带实时价格覆盖的来源定价引擎，面向组合或调试会话洞察的部署者与维护者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-insights

[English](README.md) | 中文

## 概述

使用本包读取一个部署中各会话消耗了什么、花费了多少：某个报告窗口内的 token 与费用总览、某个 UTC 日活跃的会话、单个会话的上下文构成、智能体舰队的谱系，以及生效的定价目录。费用在每次读取时按配置的价格覆盖重新计算，因此一次改价会立即作用于全部历史。数据来自一个可丢弃的 SQLite 索引，服务会从规范 Session 数据重建它。浏览器调用方通过 insights controller 访问这些读取，该 controller 同时负责按会话授权。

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

当一个组合需要呈现用量、费用、上下文或舰队事实时，把本包挂载到 session 存储、projection 注册表与 session 查询服务旁边。本服务注入 `sessions`、`sessionProjections` 与 `sessionQuery`；只有三者都可用后它才会激活，在此之前不存在 `ctx.sessionInsights` 键。

### 何时选择

当某个界面需要展示聚合用量或费用、检查是什么填满了某个会话的上下文，或追踪哪个会话派生了哪个会话时选择本包。`sessionUsageLedger` projection 单元在激活时向 projection 注册表注册，并在每个会话上记录每次请求的 token 用量，因此派生索引关闭期间账本仍在持续累积。浏览器界面调用 [insights controller](../../api/insights-controller/README.zh.md) 而不是直接调用本服务；该 controller 校验 wire 输入并按会话决定访问。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-projection'
- name: '@deepseek-ai/dsh-session-query'
- name: '@deepseek-ai/dsh-session-insights'
  config:
    path: /absolute/path/to/session-insights.db
    openAt: first-query
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `path` | 必填 | 专用的派生索引 SQLite 路径，或 `:memory:` 以将索引保留在进程内 |
| `openAt` | `startup` | `startup` 在激活时打开索引；`first-query` 推迟到首次总览或按日查询；`never` 禁用这两种查询 |
| `journalMode` | `wal` | `wal`、`delete`、`truncate` 或 `persist` |
| `staleAfterDays` | `30` | 已验证目录日期超过多少天后视为过期；Settings 字段 |
| `pricingOverrides` | `[]` | 应用于每个目录层级之前的用户价格；Settings 字段 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-session-insights)是所有受支持字段及其 JSDoc 的完整来源。

### 查询

`ctx.sessionInsights.getOverview(request)` 报告一个窗口：尾随预设（`'7d'`、`'30d'`、`'90d'`、`'365d'`）、`'all'`，或显式的包含式 `fromDay`/`toDay` 范围，并可按 `cwd`、`provider` 与 `model` 收窄，以 `nowMs` 为时钟。结果携带核心 KPI、52 周热力图、每日序列、按路由与按目录的分解、用量最大的十个会话，以及贡献者章节。`getDaySessions({ day })` 列出在某个 `YYYY-MM-DD` UTC 日有请求的会话。

`inspectContext(sessionId, { topItemsLimit })` 返回某个会话当前上下文的启发式构成：系统提示词章节、已声明的工具 schema、最大的表面条目、压缩事件，以及最近一次请求的占用率。`getFleet(sessionId)` 返回从最外层已知祖先向下到目标会话及其后代的谱系树，并带每个节点的用量、上下文压力、耗时与费用。`listPricingCatalog(options)` 返回生效目录：先是对已配置的覆盖，再是已验证的行，最后可选地附上目录回退行；在 options 中额外传入的 `overrides` 排在已配置的覆盖之前。

### 定价与 Settings 持久化

某个路由的价格来自第一个认识它的层级：用户覆盖、来源已验证的行，或 pi-ai 目录。未知路由，或费率全为零且没有 `knownFree` 标记的行，属于未定价并评估为 `null` 费用，绝不会评估为 `$0.00`。费率以评估日生效者为准，因此一次计划内改价会在其 `effectiveFrom` 日切换路由价格，带高峰时段调度的路由用其非高峰费率为非高峰结算定价，而当提示词超过分层边界时提示词规模分层会替换基础费率。

`staleAfterDays` 与 `pricingOverrides` 是 `session-insights` Loader entry 的易变 Config 字段。浏览器或进程内调用方通过 settings 命名空间编辑它们——以该 entry 的 id 作为 `ns` 调用 `ctx.remote.settings.update`、`replace` 或 `mutate`——settings 服务把新值存入 profile patch 中该 entry 的 `config` 下，同时 Loader 把它重新应用到运行中的服务。`ctx.sessionInsights.config.pricingOverrides.get()` 立即反映这次编辑，无需重启；由于每笔费用都在读取时评估，新价格同样作用于之前的每一次请求：下一次 `getOverview`、`getDaySessions`、`getFleet` 或 `listPricingCatalog` 调用会报告重算后的数字。[insights controller spec](../../api/insights-controller/tests/insights-pricing-override.host.spec.ts) 在真实的 Loader 树上端到端地验证了这条路径。

### 失败与恢复

类型化的 `InsightsError` 失败携带稳定的错误码：索引配置为 `openAt: never` 时为 `INSIGHTS_SQLITE_DISABLED`；窗口或日期格式错误或颠倒时为 `INSIGHTS_INVALID_REQUEST`；被检查或追踪的会话不在逻辑语料库中时为 `INSIGHTS_SESSION_NOT_FOUND`；同一贡献者 id 注册两次时为 `INSIGHTS_DUPLICATE_CONTRIBUTOR`；索引无法打开或应答时为 `INSIGHTS_DATABASE_FAILED`。失败的打开不持有任何句柄；下一次查询会重试。释放时会关闭已打开的索引。

### 贡献者接缝

插件通过 `ctx.sessionInsights.registerContributor({ id, overview?, context? })` 用自己的章节扩展每次总览与检查。每个钩子的章节按注册顺序追加；抛错的钩子会被记录并跳过，因此单个贡献者不能使一次读取失败。该注册是调用方 fiber 上的 effect，因此释放该 fiber 会移除贡献者；返回的释放函数可以更早移除它。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释服务背后的设计决策；可观察行为已在[使用本包](#use-this-package)中说明。

### 设计概念

- **账本在前，索引在后。** `sessionUsageLedger` projection 把每个会话已结算的请求折叠为按 UTC 日、provider 路由、高峰时段与提示词分层键控的可计价单元。派生 SQLite 索引随后跨会话聚合这些单元，因此一次对账即可服务于所有窗口。
- **费用在读取时计算。** 索引存储 token 计数，从不存储价格。每次查询都按当时生效的覆盖与过期天数评估这些单元，这正是 Settings 编辑能够回溯生效的原因。
- **来源随每个数字一同传递。** 每个已计价的分解都记录其价格来自何处以及有多新，因此界面可以区分已验证价格、目录回退与用户覆盖。
- **可丢弃、受保护的索引。** 数据库带有自己的 application id；外来或无主的文件会在任何修改性 pragma 之前被拒绝，而属于本应用但 schema 版本不同的文件会就地重建。

### 源码地图

| 文件 | 角色 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ctx.sessionInsights` 服务：Config、索引生命周期、五个读取与贡献者接缝 |
| [`src/ledger-projection.ts`](src/ledger-projection.ts) | `sessionUsageLedger` projection 单元以及高峰时段与提示词分层分类器 |
| [`src/aggregate.ts`](src/aggregate.ts) | 窗口解析以及基于索引单元的总览与按日列表计算 |
| [`src/sqlite-store.ts`](src/sqlite-store.ts) | 对持久化、活跃会话存储与 projection 缓存的对账 |
| [`src/schema.ts`](src/schema.ts) | 派生索引 schema、application id 所有权与打开守卫 |
| [`src/pricing-catalog.ts`](src/pricing-catalog.ts) | 已验证与目录价格行 |
| [`src/pricing-engine.ts`](src/pricing-engine.ts) | 按层级解析价格、计划内变更、高峰调度、提示词分层与目录列表 |
| [`src/context-inspector.ts`](src/context-inspector.ts) | 单个会话的启发式上下文构成与占用率 |
| [`src/fleet.ts`](src/fleet.ts) | 舰队谱系追踪与汇总 |

### 索引生命周期

在 `first-query` 下，服务激活时不导入 `node:sqlite`；首次总览或按日查询打开索引，不可用的文件会让该查询以 `INSIGHTS_DATABASE_FAILED` 失败，而不是让激活失败。在 `startup` 下，同样的打开发生在激活期间。每次查询先对账索引：revision 已变化的持久化快照会被重新读取，活跃会话通过连接局部的 TEMP 表遮蔽其持久化行，而已挂载的 projection 缓存提供检查点。断电可能丢失最近的索引事务，因为 WAL 索引以 `synchronous=NORMAL` 运行；对账会从规范 Session 数据恢复它们。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

当服务契约不够用时阅读这些页面。它们从浏览器入口延伸到本包读取的单元以及定价证据。

- [Insights controller](../../api/insights-controller/README.zh.md)——构成本服务之上的 `insights` Remote 命名空间：wire 校验、失败错误码与按会话访问。
- [Session projection 注册表](../../session/session-projection/README.zh.md)——`sessionUsageLedger` 单元向其注册的注册表。
- [Session 查询](../session-query/README.zh.md)——支撑上下文检查与舰队追踪的精确读取与谱系追踪。
- [Session 统计](../../session/session-stats/README.zh.md)——总览 KPI 所依据的全日志轮次与步数计数。
- [Session projection 子系统参考](../../../docs/subsystems/session-projection.zh.md)——projection 单元、快照与变更流。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本服务从已记录的会话事件派生读取模型，并且不注册任何面向模型的内容。

#### KV Cache 影响

无；本包既不组装也不发送 provider 请求，对其定价字段的 Settings 编辑不会改变任何模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制界定了本包何时不适用或需要运维上的注意。它们是当前包的约束。

- **受信任的上下文级服务**——`ctx.sessionInsights` 不执行调用方授权；进程内调用方自行执行策略，浏览器调用方经由 insights controller，由它按会话决定面向会话的读取。
- **同步的 SQLite 执行**——查询运行期间 `DatabaseSync` 会阻塞 JavaScript 线程，并且无法中断已在执行的语句。
- **估算而非账单**——费用使用已配置的目录与覆盖；未定价的路由产生 `null` 总额，并由 `unpricedRequests` 统计缺失部分，而早于 `staleAfterDays` 的已验证行会被报告为过期而不会重新定价。
- **单所有者的派生索引**——一个进程中的一个服务拥有每个索引路径；不支持外部写入者与多进程共享。
- **禁用索引只禁用两种读取**——在 `openAt: never` 下，总览与按日列表以 `INSIGHTS_SQLITE_DISABLED` 失败，而上下文检查、舰队谱系与定价目录继续可用。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
