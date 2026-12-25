---
description: "Web 插件页的技能标签页：浏览已配置的技能来源、审查源码文件与本地静态安全审计，并跨作用域管理已安装技能。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-skill-market

[English](README.md) | 中文

## 概述

`ui-skill-market` 通过 [`ui-plugin-manager`](../ui-plugin-manager/README.zh.md) 声明的 `plugins.tab` 槽位，为**插件**页面贡献**技能**标签页。用户可在只读技能发现（默认启用 `skills.sh` 并逐源隔离错误）与跨用户、工作区和会话作用域的受管技能管理之间切换。点击任意发现条目将打开四标签审查视图，涵盖概览 Markdown、有界源码文件预览、带琥珀色风险确认或二进制硬拦截的本地确定性安全审计以及更新前文件差异；已安装技能提供启用与模型自动调用开关、实时完整性校验、快照回滚与卸载确认。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

[Web 应用包组](../../bundle/web-app/README.zh.md) 在 `ui-plugin-manager` 旁将本包挂载为 `ui-skill-market` 行。打开左侧栏**插件**后选择**技能**即可使用。

- **发现技能**在选定来源上执行只读搜索，不写盘且不执行脚本。单个来源失败仅影响当前来源并提供重试，其余来源不受影响；**管理技能来源…** 通过 `skillMarket.setSources` 增删 `skills-sh`、`github`、`well-known` 或 `dsh-index` 来源。
- **安装前审查**在内存中读取有界文件并展示四个标签页：**概览**（`SKILL.md` 渲染、来源元数据以及作用域与 `modelInvocable` 选项）、**文件与源码**（有界文本预览与伴随脚本/拦截二进制徽标）、**安全审计**（本地 `skill-audit` 摘要、带行号与文件跳转的风险项、含脚本或告警时的琥珀色确认流以及违禁二进制硬拦截）与**版本与变更**（相对目标作用域已安装副本的更新前文件差异）。
- **已安装**通过 `skillManager.list` 列出受管技能，提供内联**启用**与**模型自动调用**开关、文件预览、`skills-lock.json` 实时完整性校验、快照回滚以及卸载确认。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

[`src/client/skill-store.ts`](src/client/skill-store.ts) 中的 `SkillMarketController` 在不依赖 React 的 `SnapshotStore` 内管理全部 `remote.skillMarket` 与 `remote.skillManager` 调用，自动丢弃过期序号的响应，并在收到 `skill-market/changed`、`skill-manager/changed` 与 `connection/reset` 时刷新。[`src/client/SkillMarketSection.tsx`](src/client/SkillMarketSection.tsx) 为纯展示组件，仅通过 `--dsw-*` 语义令牌着色且零 `backdrop-filter`。全部产品文案集中存放于 [`src/client/locales.ts`](src/client/locales.ts) 的 `skillMarket` 语言命名空间。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无。本包仅在浏览器中呈现宿主技能市场与技能管理器数据，不向模型请求添加任何内容。

#### KV 缓存影响

无。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **已安装列表仅含受管技能**——仅由 `dsh-skill-filesystem` 发现、没有 `skill-manager` 记录的本地目录技能不会在此提供回滚或卸载操作。
- **纯 Markdown 预览**——`SKILL.md` 预览通过带 `omitHtml` 的 `MarkdownText` 渲染并省略原始 HTML。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
