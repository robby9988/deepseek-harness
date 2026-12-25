---
description: "对 KV 缓存友好的基线记忆注入、双轨后台自动提取、静态提示词指引与四个记忆工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-memory

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-tool-memory` 将 `ctx.memory` 接入智能体循环，且不会在会话中途破坏 KV 缓存前缀。它通过仅限宿主的 `memoryBaseline` 会话投影追踪基线状态，仅在会话开始及 `compaction/summary` 之后注入一次冻结的 `<system-reminder>` 快照，注册四个静态定义工具（`memory_search`、`memory_read`、`memory_write`、`memory_delete`），贡献静态 `tool:memory` 提示词区块，并在空闲轮次间隔与压缩摘要时运行双轨后台自动提取器。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在 `memory`、`tools`、`systemPrompt`、`sessionProjections`、`workingDirectory` 与 `agents` 之后挂载本插件。可选的 `llm` 与 `sessionQuery` 服务用于启用后台自动提取；缺少任一服务时提取会安静跳过。

### 配置项

| 字段 | 默认值 | 含义 |
|---|---|---|
| `injectBaseline` | `true` | 在会话开始及 `compaction/summary` 之后注入冻结的 `MEMORY.md` 基线 |
| `maxSearchResults` | `10` | `memory_search` 返回结果数的硬上限（整数 `>= 1`） |
| `autoExtract.enabled` | `true` | 是否启用双轨后台自动提取 |
| `autoExtract.everyTurns` | `6` | 空闲触发提取之间最少完成的轮次数（整数 `>= 1`） |
| `autoExtract.minTranscriptChars` | `800` | 调用提取模型前所需的最小转录字符数（整数 `>= 1`） |
| `autoExtract.provider` | `""` | 显式覆盖提取 provider 路由；为空时复用会话最近一次回复路由 |
| `autoExtract.model` | `""` | 显式覆盖提取模型 id；为空时复用会话最近一次回复路由 |
| `autoExtract.maxTokens` | `1024` | 提取请求的最大输出 token 数（整数 `>= 1`） |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部结构——点击展开</summary>

| 文件 | 职责 |
|---|---|
| [`src/projection.ts`](src/projection.ts) | 仅限宿主的 `memoryBaseline` 投影，折叠 `memory-baseline`、`compaction/summary`、`turn/end` 与 `assistant/message` |
| [`src/tools.ts`](src/tools.ts) | 使用 `defineTool` 构建的 `memory_search`、`memory_read`、`memory_write` 与 `memory_delete` 定义 |
| [`src/extractor.ts`](src/extractor.ts) | 双轨后台自动提取器，含 fail-closed JSON 解析、单会话并发锁与可中止卸载 |
| [`src/index.ts`](src/index.ts) | Loader 入口（`name`、`inject`、`Config`、`apply`）、静态 `tool:memory` 区块与 `agent/pre-step` 注入器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [memory 组地图](../README.zh.md)——`packages/memory` 下四个包的总体概览。
- [记忆服务接缝](../memory/README.zh.md)——品牌类型、`MemoryBaselineSource` 与 Muse 治理规则。
- [本地记忆提供者](../memory-local/README.zh.md)——承载 `ctx.memory` 的存储后端。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词指引

#### 模型看到的内容

静态 `tool:memory` 区块注册在 `TOOL_MEMORY` 顺序位置，禁用变量插值，并带有固定退场提示（`Persistent memory tools are no longer available in this session.`）。

##### 静态区块模板

```markdown
Persistent memory tools are available: `memory_search`, `memory_read`, `memory_write`, and `memory_delete`.
Frozen baseline memory entries may appear once at session start or after compaction; treat `[stale: ...]` entries as unverified and check the underlying files before relying on them.
Use `memory_write` only for durable cross-session facts (user preferences, explicit corrections, stable project conventions, external references). Do not store transient errors, ports, session ids, or temporary progress notes.
```

#### Token 影响

插件挂载期间产生固定的系统提示词开销。

#### KV 缓存影响

插件保持加载时前缀完全稳定；文本不包含动态变量或会话专属路径。

### 基线提醒注入

#### 模型看到的内容

在会话首个获准步骤（以及 `compaction/summary` 之后的第一个获准步骤）中，若 `injectBaseline` 为 `true` 且渲染后的索引非空，则会在该步骤输入消息前前置一条 `source.kind = "memory-baseline"` 的持久 `user/message`。

##### 提醒包裹模板

```markdown
<system-reminder>
The following persistent memory index is a frozen session baseline. Verify any entry marked `[stale: ...]` before acting on it. Use `memory_search`/`memory_read` for details and `memory_write`/`memory_delete` to update.

<rendered MEMORY.md baseline>
</system-reminder>
```

#### Token 影响

仅在会话开始与每次压缩周期各支付一次，体积受提供者每个作用域的 `maxIndexBytes` 约束。

#### KV 缓存影响

仅追加且保留前缀：会话中途调用 `memory_write` 或 `memory_search` 绝不会修改或重新注入后续步骤的基线。

### 记忆工具

#### 模型看到的内容

模型看到四个静态工具定义：`memory_search`、`memory_read`、`memory_write` 与 `memory_delete`。只读工具 `memory_search` 与 `memory_read` 声明 `isConcurrencySafe: () => true`。

#### Token 影响

工具可见期间产生固定的声明开销，以及每次调用返回的紧凑文本结果。

#### KV 缓存影响

在注册与限制不变时前缀保持稳定；工具调用结果仅追加到对话尾部，不修改早期消息。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **提取水位线仅存于进程内存**——`lastExtractedSeq` 与 `lastExtractedTurn` 保存在进程级 `WeakMap<Session, ...>` 中，未新增持久会话事件。
- **不在轮次中途刷新基线**——新写入的记忆可通过 `memory_search`/`memory_read` 立即查到，但冻结的基线提醒需等到下次 `compaction/summary` 或新会话才会更新。
- **fail-closed JSON 提取**——格式错误的提取结果会记录警告并丢弃，不会重试。
