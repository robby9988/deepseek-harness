---
description: "内置 Pathfinder 分层推理技能包：默认仅手动触发，包含精简路由 SKILL.md 与八份按需加载的零脚本领域指南。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-pack-pathfinder

[English](README.md) | 中文

## 概述

目录中注册一个 `pathfinder` 分层技能包。它默认仅允许手动 `/pathfinder` 调用（`disable-model-invocation: true`、`modelInvocable: false`），因此在用户显式触发或通过配置/技能页开启模型自动调用之前，不占用任何提示词 token。其 `SKILL.md` 作为路由器指向相对于 `resourceBase` 的八份精简零脚本 Markdown 子指南。

## 目录

- [使用本包](#use-this-package)
- [内置子指南](#included-guides)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

[基础包组](../../bundle/base/README.zh.md) 在 `dsh-skill` 与 `dsh-tool-skill` 旁挂载该提供方。

```yaml
- id: skill-pack-pathfinder
  name: '@deepseek-ai/dsh-skill-pack-pathfinder'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `assetRoot` | 随包 `assets/` | 包含 `pathfinder` 目录（含 `SKILL.md` 与 `guides/`）的绝对目录。 |
| `modelInvocable` | `false` | 是否允许模型自动看到并调用 `pathfinder`；`false` 表示仅允许 `/pathfinder` 手动调用。 |

相对路径 `assetRoot` 会拒绝注册。缺失或无效的 `SKILL.md` 会为每类不同失败记录一条警告并在完整目录中省略该技能；瞬态读取错误会让发现保持不完整以便注册表重试。

<a id="included-guides"></a>
## 内置子指南

| 子指南 | 适用场景 |
|---|---|
| `guides/engineering-architecture.md` | 选择模块边界、归属、API、存储或迁移路径 |
| `guides/debugging-root-cause.md` | 排查崩溃、不稳定测试或回归问题 |
| `guides/security-threat-model.md` | 审查信任边界、不可信输入、鉴权或供应链 |
| `guides/research-causality.md` | 区分相关与因果，核查混杂变量与偏差 |
| `guides/product-strategy.md` | 界定功能范围、权衡取舍与明确非目标 |
| `guides/data-experimentation.md` | 设计基准测试、A/B 实验与护栏指标 |
| `guides/decision-memo.md` | 撰写精简的 RFC、提案与权衡备忘录 |
| `guides/negotiation-alignment.md` | 对齐利益相关方、解决范围分歧与交接预期 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

提供方在目录发现与加载时读取 `pathfinder/SKILL.md`，声明 `source: 'bundled'`、`provider: 'dsh-pathfinder'`、`rank: BUNDLED_SKILL_RANK`，并暴露 `resourceBase: { kind: 'directory', path: '<assetRoot>/pathfinder' }`。由于不包含任何脚本，`auditSkillDirectory` 返回 `riskLevel: 'clean'`，`detectSkillPackGuides` 返回全部八份子指南路径。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 提供方注册、`SKILL.md` 读取与配置校验。 |
| [`assets/pathfinder/SKILL.md`](assets/pathfinder/SKILL.md) | 路由文档及指向 `guides/*.md` 的路由表。 |
| [`assets/pathfinder/guides/`](assets/pathfinder/guides/) | 八份精简的 Markdown 领域推理子指南。 |

</details>

-----

<a id="model-experience"></a>
## 模型体验

通过 `dsh-tool-skill` 间接生效。在默认 `modelInvocable: false` 下，该技能不会出现在模型目录中，在用户执行 `/pathfinder` 或开启模型自动调用前不增加任何 token。

#### KV Cache 影响

默认不受影响，因为该技能不会进入 `<available_skills>`。切换 `modelInvocable` 或调用 `/pathfinder` 仅在下一轮追加目录更新或加载消息，不会改写先前前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **持久失败缓存**——恢复缺失或无效的 `SKILL.md` 后需要重启或重载插件才会重新扫描入目录。
- **英文指南正文**——随包指南正文为英文；本地化标题与说明位于 `locale/*.json`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
