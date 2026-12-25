---
description: "memory 组地图：对 KV 缓存友好的原生持久化记忆、Muse 熵账本治理、模型工具以及 /memory 斜杠命令。"
kind: "package-group"
---

# packages/memory

[English](README.md) | 中文

## 概述

memory 组提供跨会话的原生用户与项目持久化记忆，且不会在对话中途破坏 KV 缓存前缀。它定义了 `ctx.memory` 服务接缝（`memory`），提供本地 Markdown 与 `StorageDomain` Muse 熵账本实现（`memory-local`），挂载 KV 缓存安全基线注入、双轨后台自动提取及四个模型工具（`tool-memory`），并暴露面向人类的 `/memory` 斜杠命令（`command-memory`）。

## 目录

- [包列表](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包列表

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`memory`](memory/README.zh.md) | 抽象 `ctx.memory` 服务接缝、Git worktree 工作区键解析、Markdown frontmatter 编解码及纯 Muse 治理规则 | 定义 `ctx.memory` |
| [`memory-local`](memory-local/README.zh.md) | 基于本地 Markdown 与 `StorageDomain` `memory_ledger` 的实现，负责漂移检测、磁盘回同步与零命中衰减 | 提供 `ctx.memory` |
| [`tool-memory`](tool-memory/README.zh.md) | 每会话一次及压缩后基线注入、双轨后台提取器以及 `memory_search` / `memory_read` / `memory_write` / `memory_delete` | 注册到 `ctx.tools`、`ctx.systemPrompt`、`ctx.sessionProjections` |
| [`command-memory`](command-memory/README.zh.md) | 面向人类的 `/memory` 斜杠命令，支持看板、列表、不递增命中的查看、置顶、晋升、归档、删除与维护 | 注册到 `ctx.commands` |

-----

<a id="related-documentation"></a>
## 相关文档

- [持久化记忆子系统参考](../../docs/subsystems/memory.zh.md)——`ctx.memory` 服务 API、`MemoryEntry` 字段与 `MemoryBaselineSource`。
- [记忆服务接缝](memory/README.zh.md)——共享品牌类型、`MemoryBaselineSource` 与纯编解码/治理辅助函数。
- [本地记忆提供者](memory-local/README.zh.md)——目录布局、Muse 账本模式与配置边界。
- [模型记忆工具](tool-memory/README.zh.md)——KV 缓存安全基线生命周期与双轨提取触发条件。
- [人类 `/memory` 命令](command-memory/README.zh.md)——斜杠命令子命令与无命中计数查看。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
