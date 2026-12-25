---
description: "生成冻结索引存根与单个可变工作记忆状态检查点的前缀缓存感知可召回压缩后端。"
kind: "package-reference"
---

# @deepseek-ai/dsh-compact-recallable

[English](README.md) | 中文

## 概述

本包将 `ctx.compaction` 接缝实现为前缀缓存感知、可召回的压缩后端。它不再在每次压缩时重写整段头部单一摘要，而是将新陈旧的历史拆分为平衡分块并压缩为冻结索引存根，其后附带一个涵盖决策、约束与后续步骤的可变状态检查点。每个检查点均以代码确定的页脚结尾，引用其 `compaction/summary` 序号，使 `@deepseek-ai/dsh-tool-recall` 可从持久会话日志中按原文召回。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在长会话需要稳定提示词缓存前缀与无损会话内历史召回时，将本后端与 `dsh-session-query` 及可选的 `@deepseek-ai/dsh-tool-recall` 一同挂载。

### 最小可用组合

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-projection'
- name: '@deepseek-ai/dsh-token-meter'
- name: '@deepseek-ai/dsh-session-query-sqlite'
- name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
- name: '@deepseek-ai/dsh-compact-recallable'
- name: '@deepseek-ai/dsh-tool-recall'
```

### 配置项

所有配置均为可选。压力阈值、保留策略、模型覆盖和重试字段与 `@deepseek-ai/dsh-compaction-basic` 保持一致；另有四个字段控制分块与存根上下文：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `chunkTokens` | `8000` | 每个冻结索引分块的目标 Token 预算；需为 `>= 256` 且 `>= stubTokens * 2` 的整数。 |
| `stubTokens` | `250` | 每个冻结索引存根的最大输出 Token 预算；需为 `>= 64` 且满足 `stubTokens / chunkTokens <= 0.25` 的整数。 |
| `stateMaxTokens` | `2048` | 可变状态检查点的最大输出 Token 预算；需为 `>= 128` 的整数。 |
| `recentStubsContext` | `2` | 为保持连续性而传入新存根请求的最近已提交存根数量；需为 `>= 0` 的整数。 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

### 投影与异步历史读取

挂载在 `ctx.sessionProjections` 上的私有 `recallableCompaction` 投影增量追踪开放轮次、未配对的 `compaction/start` 元数据、`session/end-seed`、已作答路由、系统头部序号、轮次起始序号、已提交检查点元数据以及最新状态类 `compaction/summary` 序号。生产模块均不调用已弃用的同步会话事件读取接口；完整转录通过 `ctx.sessionQuery.readSession()` 异步读取。

### 两阶段执行与崩溃恢复

每轮压缩的第一阶段在表面之外执行：所有非纯代码存根摘要与可变状态重写并发运行；仅包含历史召回工具调用与结果（`history_read`/`history_search`）的分块以及失败的存根模型调用都会降级为确定的纯代码指针存根，不会中断整轮压缩。膨胀守卫将候选替换节点的估算 Token 总数与被替换跨度的路由计价 Token 比较；若未严格变小，自动压力触发会干净关闭而不修改表面，手动 `compactNow` 则抛出 `ManualCompactionError('summary')`。第二阶段按从左到右顺序依次提交存根、最后提交状态检查点，使每个 `compaction/summary` 与其后附带确定页脚的替换 `user/message` 严格相邻。若先前轮次在提交中途崩溃并留下无尾部状态检查点的已提交存根，下一轮会读取日志中最新的状态类 `compaction/summary` 作为合并基准并无条件提交剩余跨度。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecallableCompactionEngine` 服务、自动压力/切模/溢出监听器及入口分发 |
| [`src/config.ts`](src/config.ts) | 加载期校验与路由模型策略解析 |
| [`src/projection.ts`](src/projection.ts) | 增量 `recallableCompaction` 会话投影 |
| [`src/planner.ts`](src/planner.ts) | 冻结感知范围选择、平衡且对齐轮次边界的分块及纯召回检测 |
| [`src/summarizer.ts`](src/summarizer.ts) | 共享前缀存根与状态模型请求、纯代码指针正文及页脚拼接 |
| [`src/transaction.ts`](src/transaction.ts) | 两阶段并发执行、膨胀守卫、从左到右原子提交与崩溃恢复 |
| [`src/types.ts`](src/types.ts) | 公共配置与已解析预算类型 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [压缩接缝](../compaction/README.zh.md) — 共享的 `CompactionEngine` 服务、页脚辅助函数与转录渲染器。
- [召回工具](../tool-recall/README.zh.md) — 基于日志检查点的 `history_read` 与 `history_search` 消费端。
- [基础压缩后端](../compaction-basic/README.zh.md) — 同一接缝上的单一检查点参考后端。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文 — 点击展开</summary>

无。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 会话历史

#### 模型看到的内容

压缩后模型看到 `[system][stubs…][state][tail]`。先前提交的冻结索引存根在跨轮压缩中保持逐字节不变。每个存根以 `[checkpoint c<summarySeq>: shadows conversation span #<start>–#<end>; originals retrievable via history_read]` 结尾，唯一的可变状态检查点以 `[state checkpoint c<summarySeq>: shadows conversation span #<start>–#<end>; originals retrievable via history_read]` 结尾。

#### Token 影响

膨胀守卫保证自动压缩仅在候选替换总估算 Token 严格小于被替换跨度的路由计价 Token 时才提交。每个存根受 `stubTokens` 限制，状态检查点受 `stateMaxTokens` 限制。

#### KV 缓存影响

已提交的冻结存根不会改写也不会重新进入后续压缩区域，因此缓存失效从被取代的状态检查点开始，而非位置零。

### 辅助摘要请求

#### 模型看到的内容

存根请求接收下方固定前言、逐字节相同的轮次起始状态检查点背景、此前存根的 `Keywords:` 行、最近已提交存根以及目标分块转录。状态请求接收固定状态前言、先前的状态检查点以及全部新陈旧的会话事件。

##### Stub preamble

```markdown
Write a terse chronological index entry for ONLY the conversation chunk in the final user message.
Include 2-3 concise lines describing what happened, followed by one line starting with `Keywords:` listing low-frequency literal anchors (exact error strings, config keys, file paths, numeric values).
Do not summarize the background state checkpoint. Do not repeat keywords already listed under previously indexed keywords unless newly changed. Do not write any checkpoint footer or pointer.
Return only the index entry text. Do not call tools or mention compaction.
```

##### State preamble

```markdown
Produce the updated working-memory state checkpoint merging still-current facts from the prior state checkpoint (when provided) with the newly staled conversation below.
Merge instead of restating: keep active goals, decisions and rationale, constraints, exact paths, commands, error strings, values, current state, open questions, and next steps. Drop stale facts.
Do not write any checkpoint footer or pointer. Return only the checkpoint text. Do not call tools or mention compaction.
```

#### Token 影响

每个非纯代码存根分块和尾部状态重写各发起一次 `purpose: 'compaction'` 的 `ctx.llm.stream()` 请求，分别受 `stubTokens` 与 `stateMaxTokens` 限制。纯召回分块零模型调用。

#### KV 缓存影响

同一轮次的所有并发存根请求共享完全一致的固定前言与轮次起始状态检查点前缀，便于支持前缀缓存的提供商跨分块复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **长会话会累积冻结存根** — 存根前缀随已压缩历史线性增长；前缀压力下的纯代码存根合并已延期。
- **膨胀守卫推迟时会暂时保留未压缩上下文** — 当候选替换未严格小于被替换跨度时，自动压力压缩会推迟直至累积更多陈旧历史。
- **启发式计价驱动膨胀守卫** — 替换估算使用 `ctx.tokenMeter` 的固定启发式，相较提供商分词器可能低估中日韩文本或密集 JSON 模式。
- **显式单区域压缩产出单节点** — `compactRegion` 始终为请求范围生成单一状态类替换节点，而不拆分为冻结存根。
- **尚无回声检测与周期状态刷新** — 存根与状态间的重复表述检测以及多轮演进后的漂移刷新均留待长时程基准验证后再引入。
