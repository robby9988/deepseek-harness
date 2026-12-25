---
description: "基于 StorageDomain Muse 熵账本（memory_ledger）的本地 Markdown 持久化记忆提供者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-local

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-memory-local` 在 `<root>/user/` 与 `<root>/projects/<workspaceKey>/` 下使用带 YAML frontmatter 的人类可编辑 Markdown 文件实现 `ctx.memory`，并配合 `StorageDomain` 数据表（`memory_ledger.entries`）追踪 Muse 熵元数据、命中次数、验证路径漂移、磁盘回同步与零命中归档衰减。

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

在 `storageDomain` 之后挂载本插件，即可在本地磁盘持久化记忆，并让关联 Git worktree 共享同一项目目录。

### 配置项

| 字段 | 默认值 | 含义 |
|---|---|---|
| `root` | `<DSH_HOME>/memory` | 存放 `user/` 与 `projects/<workspaceKey>/` Markdown 目录树的根目录 |
| `maxIndexBytes` | `4096` | 每个作用域 `MEMORY.md` 索引的严格 UTF-8 字节上限（整数 `>= 256`） |
| `archiveAfterDays` | `30` | 零命中且未置顶的活跃条目衰减为 `archived` 前的天数（整数 `>= 1`） |
| `maxEntriesPerScope` | `200` | 每个作用域允许保留的最大非归档条目数（整数 `>= 10`） |

### 存储布局

用户记忆位于 `<root>/user/MEMORY.md` 与 `<root>/user/entries/<id>.md`。项目记忆位于 `<root>/projects/<workspaceKey>/MEMORY.md` 与 `<root>/projects/<workspaceKey>/entries/<id>.md`。每次变更都会原子写入条目文件、更新 `memory_ledger` 并重新生成对应作用域的 `MEMORY.md`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部结构——点击展开</summary>

| 文件 | 职责 |
|---|---|
| [`src/ledger.ts`](src/ledger.ts) | Zod v4 记录模式与 `memory_ledger` `StorageDomain` 声明 |
| [`src/files.ts`](src/files.ts) | 安全 id 校验、临时文件重命名原子写入、SHA-256 路径指纹与 `</system-reminder>` 转义 |
| [`src/index.ts`](src/index.ts) | 带 FIFO 写入串行化与 Muse 维护逻辑的 `LocalMemoryService` 插件类 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [记忆服务接缝](../memory/README.zh.md)——接口契约、工作区键规则与编解码辅助函数。
- [模型记忆工具](../tool-memory/README.zh.md)——注入由 `buildBaseline` 生成的基线快照。
- [人类 `/memory` 命令](../command-memory/README.zh.md)——在不递增 `hitCount` 的前提下查看条目。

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

### 基线快照输出

#### 模型看到的内容

`LocalMemoryService` 不直接注册工具或提示词区块。当消费方调用 `buildBaseline(cwd)` 时，它返回拼接后的 `User Memory` 与 `Project Memory (<workspaceKey>)` Markdown 区块，并将字面量 `</system-reminder>` 闭合标签转义为 `<\/system-reminder>`，防止存储的记忆内容逃逸出包裹标签。

#### Token 影响

`buildBaseline` 返回的每个作用域索引都严格限制在 `maxIndexBytes` UTF-8 字节以内，因此合并快照上限约为两倍 `maxIndexBytes` 加一个分隔空行。

#### KV 缓存影响

本提供者在写入、命中与维护时只更新磁盘上的 `MEMORY.md`，不会把变更推送到活跃的模型请求中；快照何时进入对话历史由调用方决定。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅单进程写入串行化**——内部 FIFO 队列只在单个 `LocalMemoryService` 实例内串行化变更；多进程共享同一 `<root>` 时没有跨进程文件锁。
- **大文件指纹上限**——超过 16 MiB 的文件仅记录存在性与字节数，不会读取字节计算 SHA-256 摘要。
- **尽力而为的磁盘回同步**——`maintain()` 遇到磁盘上无法读取或损坏的 Markdown 文件时会记录警告并跳过，不会中断整次审计。
