---
description: "面向模型的 history_read 与 history_search 工具，用于无损、只读地召回会话内已压缩检查点。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-recall

[English](README.md) | 中文

## 概述

本包注册两个只读、并发安全的模型工具 —— `history_read` 与 `history_search` —— 以及静态的 `tool:recall` 系统提示词章节。两个工具均通过 `ctx.sessionQuery.readSession()` 异步读取持久会话日志，使模型能够按原文查看任意已提交 `compaction/summary` 检查点遮蔽的跨度，包括仅被已取代状态检查点遮蔽的跨度（两跳可达），无需任何侧车索引存储。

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

将本插件与 `tools`、`systemPrompt` 及 `sessionQuery` 提供方（例如 `dsh-session-query-sqlite`）一同挂载，使智能体可以召回压缩检查点页脚背后的原始消息。

### 最小可用组合

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-query-sqlite'
- name: '@deepseek-ai/dsh-compact-recallable'
- name: '@deepseek-ai/dsh-tool-recall'
```

### 配置项

所有配置均为可选，并在加载时校验：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxReadChars` | `8000` | 单页 `history_read` 返回的最大字符数；需为 `>= 256` 的安全整数。 |
| `defaultSearchLimit` | `10` | `history_search` 默认返回的最大命中数；需为 `>= 1` 的安全整数。 |
| `maxSearchLimit` | `50` | `history_search` 允许的最大 `limit`；需为 `>= defaultSearchLimit` 的安全整数。 |
| `snippetContextChars` | `160` | 每条字面量命中片段的目标窗口长度；需为 `>= 20` 的安全整数。 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

### 纯日志驱动召回

两个工具均不维护索引或侧车缓存。每次调用都通过 `ctx.sessionQuery.readSession(exec.agent.session.id)` 读取调用方会话（非智能体调用方会被 `RecallError` 的 `RECALL_AGENT_REQUIRED` 错误拒绝）。`history_read` 解析已提交的 `compaction/summary` 事件（不存在的序号及孤立的 `compaction/start` 序号会被 `RECALL_CHECKPOINT_NOT_FOUND` 拒绝），通过 `renderTranscriptEvents(..., { labelStateCheckpoints: true })` 渲染其 `shadowedSeqs`（使被取代的状态检查点保留 `[prior state checkpoint]` 标签与原始页脚），并按 UTF-16 代理对安全边界切片。`history_search` 在所有已提交 `compaction/summary` 的遮蔽跨度（或指定单个检查点）上执行不区分大小写的字面量扫描，返回 `scannedCheckpoints`、`scannedEvents`、`matched`、`truncated`，以及在零命中时指向 `history_read` 的字面量检索提示 `hint`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis 插件入口（`name`、`inject`、`Config`、`apply`、`RecallError`）、`tool:recall` 章节及工具注册 |
| [`src/config.ts`](src/config.ts) | 加载期校验与默认值解析 |
| [`src/errors.ts`](src/errors.ts) | `RecallError` 子类与稳定错误码 |
| [`src/recall.ts`](src/recall.ts) | 检查点 ID 解析、代理对安全分页及字面量搜索辅助函数 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [压缩接缝](../compaction/README.zh.md) — 共享的页脚格式化/解析与 `renderTranscriptEvents`。
- [可召回压缩后端](../compact-recallable/README.zh.md) — 生成引用 `history_read` 的冻结索引存根与状态检查点。
- [会话查询](../../session-query/session-query/README.zh.md) — 异步且经重放校验的日志读取。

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

### 系统提示词章节

#### 模型看到的内容

挂载本插件时，`tool:recall` 以 `TOOL_RECALL` 顺序注册，使用下方静态文本并在卸载时附带静态退役提示。

##### Prompt section text

```markdown
Compacted history checkpoints end with a footer naming their checkpoint id (for example `[checkpoint c12: ...]` or `[state checkpoint c12: ...]`).
Use `history_search` for case-insensitive literal lookup across all shadowed spans (including spans behind superseded state checkpoints).
Use `history_read` with a checkpoint id and optional `offset` cursor to read the original conversation transcript verbatim.
```

#### Token 影响

静态 `tool:recall` 章节在每次请求上增加少量固定提示词 Token 开销；仅在插件卸载后才会被退役提示替换。

#### KV 缓存影响

由于该章节文本与两个工具定义均为不随压缩进度变化的静态字符串，跨轮压缩期间保持逐字节一致并保留缓存前缀。

### 历史召回工具

#### 模型看到的内容

模型可调用 `history_read`（`checkpoint`、可选 `offset`、可选 `limitChars`）和 `history_search`（`query`、可选 `checkpoint`、可选 `limit`）。返回值为包含渲染后会话转录分页或带覆盖统计与零命中 `hint` 的字面量片段 JSON 字符串。

#### Token 影响

召回输出受单页 `maxReadChars` 以及 `history_search` 的 `maxSearchLimit` 条、每条 `snippetContextChars` 字符片段上限约束。

#### KV 缓存影响

工具结果作为普通 `tool/result` 消息追加到上下文尾部，不影响先前的缓存前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅支持字面量搜索** — `history_search` 执行不区分大小写的字面量子串匹配；正则表达式、结构化 JSON 查询和语义检索已延期。
- **每次调用读取完整日志** — 每次调用均对实时会话日志执行 `ctx.sessionQuery.readSession()`，不含侧车 FTS 索引。
- **常驻注册** — 即使在从不触发压缩的短会话中，工具与提示词章节仍保持注册；懒注册已延期。
- **仅限当前会话** — 跨会话召回不在本包范围内。
