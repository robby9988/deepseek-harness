---
description: "面向人类的 /memory 斜杠命令，用于查看、置顶、晋升、归档、删除与审计持久化记忆。"
kind: "package-reference"
---

# @deepseek-ai/dsh-command-memory

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-command-memory` 在 `ctx.commands` 上注册 `/memory` 斜杠命令，使人类可以直接查看工作区记忆看板、按状态过滤列表、在不递增 `hitCount` 的情况下查看完整内容、置顶或取消置顶重要条目、晋升候选记忆、归档或删除过时记录，以及手动触发 Muse 维护审计，而无需调用模型。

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

在 `commands`、`memory` 与 `workingDirectory` 之后挂载本插件。无需额外插件配置。

### 子命令

- `/memory` 或 `/memory status`——显示工作区键、各状态计数、基线字节数及主要活跃/候选条目。
- `/memory list [active|candidate|stale|archived|all]`——按生命周期状态列出可见记忆。
- `/memory show <id>`——使用 `recordHit: false` 显示完整元数据与正文，确保人类查看不会推高 `hitCount`。
- `/memory pin <id>` / `/memory unpin <id>`——切换 `MEMORY.md` 置顶与衰减豁免状态。
- `/memory promote <id>`——将 `candidate`、`stale` 或 `archived` 条目晋升回 `active`。
- `/memory archive <id>` / `/memory delete <id>`——归档或永久删除条目。
- `/memory maintain`——执行磁盘回同步、验证路径漂移检查与零命中衰减。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部结构——点击展开</summary>

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Loader 入口（`name`、`inject`、`apply`），注册 `/memory` 命令处理器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [memory 组地图](../README.zh.md)——`packages/memory` 下四个包的总体概览。
- [本地记忆提供者](../memory-local/README.zh.md)——`/memory` 背后的存储引擎。
- [模型记忆工具](../tool-memory/README.zh.md)——基于 `ctx.memory` 的模型侧工具。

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

### 人类斜杠命令执行

#### 模型看到的内容

`/memory` 命令严格运行于 `ctx.commands` 内，直接向人类 UI 返回命令文本，不会生成模型可见的 user、assistant 或 tool 消息；只有通过 `ctx.memory` 产生的间接状态变更（如 `pin`、`promote`、`archive` 或 `delete`）会影响后续 `buildBaseline` 渲染出的快照。

#### Token 影响

每次执行 `/memory` 的直接 token 开销为零，因为命令输出不会进入模型请求。

#### KV 缓存影响

对活跃会话前缀保持中性，因为 `/memory` 既不修改对话消息，也不会在会话中途触发基线重新注入。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅输出纯文本**——命令响应返回紧凑的文本行，尚未提供结构化客户端卡片或交互式浏览器面板。
- **单条目 id 操作**——变更子命令每次只操作一个记忆 id，不支持批量过滤或交互式确认提示。
