---
description: "Host skill 生命周期服务：把整棵 skill 树审计后安装到 user、workspace 或 session 作用域，保留可回滚的副本，切换可见性，并在运行时复核完整性；Client 通过 skillManager Remote 命名空间调用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-manager

[English](README.md) | 中文

## 概述

从 Client 把整棵 skill 树安装到用户主目录、某个工作区或当前会话，并让之后的每次变更都可回滚。每次安装都会在写入任何内容之前完成审计：被阻断的树会被拒绝，有风险的树必须带上其报告给出的审计摘要重新提交。替换 skill 时，之前的树会作为快照保留，`rollback` 可将其恢复。`list`、`listInventory`、`getGovernance`、`previewDiff`、`previewFile`、`auditInstalled`、`setPolicy`、`setExternalPolicy`、`auditExternal` 和 `uninstall` 覆盖其余生命周期；每次变更都会发出 `skill-manager/changed`，界面据此重新拉取。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

[base bundle](../../bundle/base/README.zh.md) 以 `skill-manager` 行挂载该服务，Client 通过 [`dsh-api-remotes`](../../api/remotes/README.zh.md) 挂载的 `skillManager` Remote 命名空间调用它。

### 何时选择它

当产品界面需要自己掌管 skill 安装时选择它：提案树由 Client 提交，必须通过安全审计，并且可能需要回滚。只需从目录发现 skill 的场景属于 [`dsh-skill-filesystem`](../skill-filesystem/README.zh.md)，它在 `ctx.skills` 上注册而不写入任何内容；哈希、lock 编解码与审计本身属于 [`dsh-skill-audit`](../skill-audit/README.zh.md)。

### 最小配置

```yaml
- id: skill-manager
  name: '@deepseek-ai/dsh-skill-manager'
```

| 配置 | 默认值 | 含义 |
|---|---|---|
| `dshHome` | `DSH_HOME` 或 `~/.dsh` | 拥有 user 作用域 skill 与默认侧车状态的主目录。 |
| `stateDir` | `<dshHome>/cache/skill-manager` | 持久 `state.json` 所在目录。 |
| `maxSkillBytes` | `5242880` | 接受的单个 skill 树的最大字节数。 |
| `maxFiles` | `200` | 接受的单棵树的最多文件数。 |
| `maxSnapshotsPerSkill` | `5` | 每个 skill 保留的替换前副本数。 |
| `maxPreviewFileBytes` | `262144` | 预览与差异渲染的最大文本文件。 |
| `catalogTokenBudget` | `2000` | 模型自动可见 `<available_skills>` 条目的目标预估 token 预算。 |
| `staleAfterDays` | `30` | 模型自动可见 skill 连续多少天未触发后标记为长期未用。 |
| `overlapThreshold` | `0.45` | 标记路由描述重叠的 Jaccard 相似度阈值。 |
| `maxTrackedSessions` | `500` | `state.json` 中保留的按会话 `skillUsage` 汇总上限。 |

### Remote 方法

- `list({ workspacePath? })` 返回调用方可见的全部受管 skill，按名称排序，并带上描述、作用域、路径、可见性、lock 条目、最近一次审计、保留的快照与文件路径；目录或文档无法读取的 skill 会被跳过。
- `listInventory({ workspacePath? })` 返回 `{ managed, external }`，汇总受管 skill、从 `ctx.skills` 发现的未受管本地与内置 skill，以及保存在 `externalPolicies` 中的已停用条目。
- `getGovernance({ workspacePath? })` 返回目录 token 预算、合并宿主侧 `skillUsage` session projection 与持久汇总后的 per-skill 调用统计、描述重叠对，以及可执行的长期未用/重叠/遮蔽治理建议。
- `installSkill({ name, scope, workspacePath?, files, binaryFiles?, lock, acknowledgedAuditDigest?, modelInvocable? })` 审计提案、将其写入对应作用域、更新 lock，并返回条目、审计报告，以及替换时创建的快照。
- `previewDiff({ name, scope, workspacePath?, files, binaryFiles? })` 将提案与已安装的树做比较，不写入任何内容。
- `previewFile({ name, scope, workspacePath?, path })` 返回某个已安装文件的有界文本视图。
- `auditInstalled({ name, scope, workspacePath? })` 重新审计已安装的树，并报告其摘要是否仍与 lock 条目一致。
- `auditExternal({ name, workspacePath? })` 对未受管本地或内置 skill 目录运行只读安全审计，并将 `lastAudit` 摘要缓存在 `externalPolicies` 中。
- `rollback({ name, scope, workspacePath?, snapshotId? })` 恢复一个保留的副本；省略 `snapshotId` 时选择最新的一个。
- `setPolicy({ name, scope, workspacePath?, enabled, modelInvocable })` 持久化可见性覆盖，并返回其后读到的条目。
- `setExternalPolicy({ name, workspacePath?, enabled, modelInvocable })` 为未受管本地或内置 skill 持久化可见性、模型自动调用覆盖及展示元数据，使停用后的 skill 仍可见且可重新启用。
- `uninstall({ name, scope, workspacePath? })` 删除该 skill、它保留的副本与它的 lock 条目。

调用失败会报告 `skill-manager/invalid-request`、`skill-manager/not-found`、`skill-manager/limit-exceeded`、`skill-manager/audit-blocked`、`skill-manager/confirmation-required`、`skill-manager/snapshot-not-found` 或 `skill-manager/operation-failed`，各自携带其[类型声明](src/types.ts)列出的详情。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

user skill 位于 `<dshHome>/skills/<name>`，workspace skill 位于 `<workspace>/.dsh/skills/<name>`；每个作用域根目录都保存一个 `skills-lock.json` 版本 2 文件。磁盘安装会先取得该 lock 文件的锁，把被替换的树复制到 `<root>/snapshots/<name>/<id>`（按 `maxSnapshotsPerSkill` 裁剪），把提案写入暂存目录并切换到位，然后一并提交 lock 与侧车状态。session 安装不写任何磁盘：它在 `ctx.skills` 上注册一个内存提供方，并把文件保存在一个映射中。

侧车 `state.json` 为受管 skill 按作用域与名称保存记录（含可选 `installedAt`），可选按名称保存未受管本地或内置 skill 的 `externalPolicies`，并可选保存按会话 id 索引的有界 `sessionUsage` 汇总。挂载了 `sessionProjections` 与 `sessions` 时，服务会可选注册仅宿主侧的 `skillUsage` projection 单元（无 wire 视图，句柄保持私有），并在 `turn/end` 与会话销毁时按会话覆盖写入汇总。服务在 `ctx.skills` 上注册一个名为 `skill-manager` 的策略：先按名称与路径（或 session 提供方）匹配受管记录，未命中时再按名称应用 `externalPolicies`。每次策略变更都会让注册表的策略失效并发出 `skill-manager/changed`。

| 文件 | 内容 |
|---|---|
| [`src/index.ts`](src/index.ts) | 服务本身、它的十二个 Remote 方法、可选 `skillUsage` projection 注册，以及安装、回滚、外部技能治理与策略辅助函数。 |
| [`src/governance.ts`](src/governance.ts) | 纯函数实现的目录 token 估算、用量聚合、会话汇总裁剪、重叠检测与治理建议构建。 |
| [`src/usage-projection.ts`](src/usage-projection.ts) | 仅宿主侧的 `skillUsage` Session Projection 定义与严格 Zod 状态 schema。 |
| [`src/tree.ts`](src/tree.ts) | 带安装上限的树解码、暂存与原子切换，以及快照复制。 |
| [`src/state.ts`](src/state.ts) | 侧车状态的 schema、原子读写，以及作用域加名称的状态键。 |
| [`src/frontmatter.ts`](src/frontmatter.ts) | `SKILL.md` frontmatter 解析，以及注册表条目用到的字段。 |
| [`src/types.ts`](src/types.ts) | Remote 命名空间的 JSON 安全请求、结果、事件与错误类型。 |

</details>

-----

<a id="model-experience"></a>
## 模型体验

通过它在 `ctx.skills` 上注册的 `skill-manager` 策略间接影响模型：受管 skill 只有在该策略放行时才会进入模型的目录与加载器。

#### KV Cache 影响

不直接影响提示词。skill 注册表与 `dsh-tool-skill` 负责目录消息；本服务只在每次已提交的变更之后让它们的策略失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明该服务何时不适合，或需要特别运维照顾。它们是当前的包约束，而不是任务清单。

- **外部技能保持只读**——未受管的本地与内置 skill 支持 `listInventory`、`setExternalPolicy` 与只读 `auditExternal`；替换安装、`rollback` 与 `uninstall` 仅适用于经本服务安装的受管 skill。
- **session skill 随进程消失**——session 安装只注册内存提供方，从不写入磁盘；进程重启后该名称不复存在。
- **保留副本是整棵树**——每个快照都是被替换目录的完整副本，裁剪只保留最新的 `maxSnapshotsPerSkill` 个，且快照无法导出或导入。
- **作用域之间不解决冲突**——同一名称在 user、workspace 与 session 作用域是三条独立记录；模型看到哪一条由注册表的优先级决定。
- **变更事件不带差异**——消费方需要重新拉取它们展示的条目。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
