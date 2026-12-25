---
description: "统一会话洞察（上下文、性能、舰队）、输入框上下文快捷入口、/context 命令，以及带可编辑参考定价目录的全局用量仪表盘。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-insights

[English](README.md) | 中文

## 概述

在「对话」和「轨迹」旁边提供统一的会话「洞察」页签（含「上下文」「性能」「舰队」三个子视图），在输入框 `ContextMeter` 弹层中添加「深度透视上下文」按钮，注册零副作用的 `/context` 斜杠命令，并在侧边栏注册根作用域的「用量洞察」面板，提供跨会话用量分析与可编辑的三层参考定价目录。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂到提供 `slots`、`sessions`、`uiConversation`、`locale` 的客户端组合中。包会无条件注册会话 `conversation.view` 条目（`id: 'insights'`）和 `conversation.context.actions` 按钮；存在 `commandUi` 时注册 `/context`；存在 `remote`、`remoteAccess` 与 `layout` 时，在 `remoteAccess.whenAccess('insights/getOverview', ...)` 授权范围内注册 `sidebar.panellist` 和 `main` 条目（`PANEL_ID = 'insights'`）。本包没有插件配置字段。

### 何时选择它

需要查看当前会话的实时上下文占用与组成、按延迟与缓存复用比较轮次和步骤、检视父子智能体舰队用量，或通过可编辑参考定价目录汇总跨会话估算成本时选择它。需要完整事件清单、原始请求头和工具正文时选 `@deepseek-ai/dsh-client-ui-trajectory`；两个页签读同一份会话，可以同时启用。

### 最小配置

```yaml
- id: ui-insights
  name: '@deepseek-ai/dsh-client-ui-insights'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本包把客户端折叠的会话「性能」表与基于 Remote 的「上下文」「舰队」以及全局「用量洞察」视图组合在一起。六个 Conversation Definition 把已加载事件窗口折叠为 `insights` 视图目标节点，供「性能」表消费（`stats-step`、`stats-prompt`、`stats-turn-end`、`stats-code-mode`、`stats-compaction`、`stats-event`）。轮次与步骤身份取自引擎给出的 match Location，而非模块级状态，因此历史分页和多个 Session 都不会串归属。

| 文件 | 职责 |
| --- | --- |
| `src/client/index.ts` | 注册语言字典、Conversation Definition、`insights` 页签、`ContextMeter` 快捷按钮、`/context` 命令，以及受权限控制的 `sidebar.panellist` 与 `main` 条目 |
| `src/client/InsightsView.tsx` | 统一会话视图，在「上下文」「性能」「舰队」间切换并消费一次性的 `insights-tab` 跳转请求 |
| `src/client/ContextAction.tsx` | `conversation.context.actions` 按钮，关闭弹层并打开 `洞察 -> 上下文` |
| `src/client/context/ContextSubView.tsx` | 压力占用仪表、启发式组成环图、最大条目轨迹跳转、系统提示词与工具折叠列表、压缩记录与扩展指标 |
| `src/client/fleet/FleetSubView.tsx` | 父子智能体树，展示活跃状态、令牌总量、缓存命中率、估算成本与会话跳转 |
| `src/client/dashboard/UsageDashboardPage.tsx` | 跨会话 KPI 卡片、时间/工作区/模型筛选器、模型/工作区/会话拆分表，以及定价目录页签切换 |
| `src/client/dashboard/ActivityHeatmap.tsx` | 纯 SVG 52 周 UTC 活跃热力图，支持鼠标与键盘下钻查看当日会话 |
| `src/client/dashboard/DailyTrendChart.tsx` | 纯 SVG 四桶堆叠令牌柱状图，叠加单调三次缓存命中率曲线 |
| `src/client/dashboard/PricingCatalogPanel.tsx` | 可搜索的参考定价表，展示来源链接、核实日期、计划调价提醒，以及通过 `remote.settings.update('session-insights', { pricingOverrides })` 持久化的在线编辑 |
| `src/client/dashboard/chart-math.ts` | 纯 USD/单价格式化、热力图周列排版、Fritsch-Carlson 单调三次 SVG 路径构造，以及 wire 安全的覆盖价格序列化 |
| `src/client/dashboard/InsightsPanelIcon.tsx` | 使用共享线框图标原语渲染的侧边栏面板图标 |
| `src/client/use-insights-resource.ts` | 可取消异步加载 hook 与 `RemoteResult` 解包器，刷新期间保留上一份数据 |
| `src/client/performance/*` | 事件定义、折叠、聚合、压缩行、合计、格式化、偏好持久化、快照 builder 与 `StatsView` 表格 |
| `src/client/locales.ts` | 全部可见文案，覆盖 8 种 shipped 语言（`zh`、`en`、`ja`、`es`、`fr`、`de`、`ru`、`pt`） |

「上下文」子视图调用 `remote.insights.inspectContext`，不发送任何模型请求。「舰队」子视图调用 `remote.insights.getFleet`，并通过 `uiWorkspace.openSession` 打开父子或兄弟会话。当宿主未提供 Remote 服务或返回 `insights/unavailable`、`insights/sqlite-disabled` 时，两者都会降级为明确的不可用提示。

全局「用量洞察」仪表盘调用 `remote.insights.getOverview`、`remote.insights.getDaySessions` 与 `remote.insights.listPricingCatalog`。仅当 `useRemoteAccess('settings/update')` 通过且存在 `remote.settings` 时开放定价编辑；保存时会写入完整覆盖列表（优先级：用户覆盖 > 官方核实 > 目录回退），并立即重新计算概览成本。点击会话行会收起当前主面板、打开该会话并切换到 `洞察 -> 上下文`。

「性能」子视图页脚开关控制合计行、非步骤事件行、上下文增量、展开全部和上下文口径（「最新」或「累计」），偏好在浏览器范围内持久化。非步骤行默认隐藏，需打开「显示事件行（含压缩）」开关查看，且不计入步骤求和。轮次缓存命中率按上报 usage 的步骤做 token 加权。滚到顶部会通过共用 Session 分页请求更早一页，同时固定第一轮行位置防止视口跳动。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`@deepseek-ai/dsh-session-insights`](../../session-query/session-insights/README.zh.md) —— 派生 SQLite 聚合器、上下文检查器、舰队血缘与三层参考定价目录。
- [`@deepseek-ai/dsh-client-ui-trajectory`](../../client/ui-trajectory/README.zh.md) —— 本页签的表格约定参考它。
- [`@deepseek-ai/dsh-session-stats`](../../session/session-stats/README.zh.md) —— 列名口径与会话统计一致。
- [`docs/subsystems/conversation.md`](../../../docs/subsystems/conversation.zh.md) —— 视图目标与 Definition 的装配方式。

-----

<a id="model-experience"></a>
## 模型体验

无直接影响，因为所有视图与 `/context` 仅在浏览器中读取会话事件或宿主派生 projection，且不注册工具、提示词段落或模型请求。

#### KV Cache 影响

没有影响。本包不构造模型请求，也不修改提示词。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **窗口被截断时没有起始时刻。** 已加载窗口从半步中间开始时，首 token、模型用时和总用时都推导不出来；行上标「起止未知」，不估算。
- **Code-Mode 内层调用按根调用上下文并回步骤。** 内层调用不带 turn/step，因此每个根调用各自开一个以 root call id 为键的上下文，由 builder 把它的派发并回持有 runner 的那一步。窗口里丢了派发起点时仍会合并调用，但无法给出它们各自的实测耗时。
- **更早历史的加载结果显式区分重试。** 页面请求返回 `prepared`、`exhausted` 或 `retry`；如果 Chat 或轨迹视图正在加载同一个 Session 的页，洞察视图会保留加载按钮，而不是误报历史已耗尽或抛出错误。
- **没有整段墙钟 projection。** 合计行的总用时用模型用时 + 工具用时替代，因为宿主 projection 没有整段墙钟；工具段是逐调用求和，并行调用会让这段显得比非重叠墙钟更长。
- **迟到重投不是轮次。** 压缩可能把被裁剪的工具结果按原来的轮次/步骤在之后重新投递；窗口里既没有加载到的起点、也没有问题或结束标记的轮次会被丢弃，不再显示成空的幽灵行。
- **计时是推导值。** 总用时取最后一步结束减第一步开始；排队和调度等待落在「其余」段里。总用时条把工具调用画成配对区间之并，工具列仍显示逐次求和。
- **上下文组成为启发式估算。** 系统提示词、工具模式与消息 token 占比按字符数近似估算，并在界面上明确标为近似估算。
- **参考定价仅供参考。** 成本数字取决于三层定价目录（用户覆盖、带核实日期与来源链接的官方核实价格，或可选目录回退）；未定价请求不计入成本合计并在界面中单独提示。
- **提问图片走共用图片缓存。** 标签与预览用 `uiConversation.imageUrl` 解析持久附件，浏览器 URL 由缓存按 Session binding 持有并释放。读取失败时显示本地化失败状态并可重试。触屏点击标签会直接加载第一张图。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本包由实验性 `client-ui-stats` 性能表演进而来，现作为原生的统一 `ui-insights` 模块提供会话上下文、性能、舰队血缘及带可编辑参考定价的全局用量分析。

</details>

**运行时不变式：** 不发布伴生入口。性能状态完全推导自会话事件窗口；上下文、舰队、用量概览与定价目录视图通过可取消的显式 Remote 请求加载。
