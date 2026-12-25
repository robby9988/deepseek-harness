---
description: "抽象持久化记忆服务接缝（ctx.memory）、Git worktree 工作区键解析器、Markdown frontmatter 编解码器与 Muse 熵治理规则。"
kind: "package-reference"
---

# @deepseek-ai/dsh-memory

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-memory` 定义挂载于 `ctx.memory` 的抽象 `MemoryService` 契约、品牌类型 `MemoryId` 与 `MemoryWorkspaceKey`、在 `@deepseek-ai/dsh-llm` 上扩展的 `memory-baseline` 消息来源声明，以及用于 Git worktree 规范化、Markdown frontmatter 序列化、UTF-8 字节有界 `MEMORY.md` 索引渲染、防噪准入过滤、双轨分类和零命中衰减判定的纯辅助函数。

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

在实现持久化记忆提供者、基于 `ctx.memory` 注册模型工具或人类命令，或复用纯编解码器与 Muse 治理规则时依赖 `@deepseek-ai/dsh-memory`。

### 导出面

根入口导出 `MemoryService`（默认与具名）、`MemoryError`、品牌构造器 `MemoryId` 与 `MemoryWorkspaceKey`，以及纯函数 `resolveWorkspaceKey`、`serializeMemoryEntry`、`parseMemoryEntry`、`renderMemoryIndex`、`evaluateNoiseAdmission`、`classifyAutoAdmission` 和 `isEligibleForDecay`。`./types` 子路径仅导出类型定义与 `MessageSourceMap` 扩展，不引入 Cordis 运行时类。

### 跨 worktree 共享工作区键

`resolveWorkspaceKey(cwd, fs?, signal?)` 向上查找 `.git`。当 `.git` 为包含 `gitdir: <path>` 的文件时，它解析该 gitdir 内的 `commondir`，从而让主仓库及所有关联 Git worktree 对同一个共享 `.git` 目录做哈希并获得相同的 `MemoryWorkspaceKey`。在 Git 仓库之外，它回退到规范化后的 `cwd`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部结构——点击展开</summary>

| 文件 | 职责 |
|---|---|
| [`src/types.ts`](src/types.ts) | 品牌标识、生命周期枚举、DTO 接口与 `MemoryBaselineSource` 模块扩展 |
| [`src/error.ts`](src/error.ts) | 继承自 `HarnessError` 并带稳定错误码的 `MemoryError` |
| [`src/workspace-key.ts`](src/workspace-key.ts) | Git `.git` 目录与 worktree `commondir` 解析及规范键哈希 |
| [`src/codec.ts`](src/codec.ts) | 确定性 JSON 引号 YAML frontmatter 编解码器与字节有界的 `renderMemoryIndex` |
| [`src/governance.ts`](src/governance.ts) | 防噪正则过滤器、`auto-high`/`auto-low` 分类器与衰减谓词 |
| [`src/index.ts`](src/index.ts) | 抽象 `MemoryService` 基类与统一重导出 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [memory 组地图](../README.zh.md)——`packages/memory` 下四个包的总体概览。
- [本地记忆提供者](../memory-local/README.zh.md)——默认的 Markdown 与 `StorageDomain` 实现。
- [模型记忆工具](../tool-memory/README.zh.md)——注入 `memory-baseline` 消息并暴露工具的消费方。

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

### 服务接缝与索引格式

#### 模型看到的内容

本包本身不直接注册工具或提示词，但其 `renderMemoryIndex` 格式化函数定义了消费方嵌入基线提醒中的行格式：`- [<kind>] [pin] [auto] [stale: <reason>] <title>: <summary> (id: <id>)`，按 UTF-8 字节严格截断，并在溢出时附加 `_<N> additional memories searchable via memory_search_`。

#### Token 影响

本包自身产生零 token；消费插件通过 `maxIndexBytes` 约束渲染后的基线索引大小。

#### KV 缓存影响

本包本身不发送请求，因此对前缀保持中性；按 `pinned`、`kind`、`hitCount`、`updatedAt` 与 `id` 的确定性排序确保消费方重建基线时输出可复现。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅含静态噪声过滤**——`evaluateNoiseAdmission` 使用确定性长度与正则规则，不包含语义去重或向量相似度判断。
- **不包含具体提供者**——本包仅定义接缝与纯辅助函数；需组合 `@deepseek-ai/dsh-memory-local` 或自定义子类来承载 `ctx.memory`。
