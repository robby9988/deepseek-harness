---
description: "面向技能市场与只读 skill_market 工具的宿主来源读取服务：有界检索、带安全审计的预览以及受确认保护的受管作用域安装。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-market

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-skill-market` 读取用户配置的技能来源，并通过两条路径对外提供服务：经 Typert Remote 以 `skillMarket` 命名空间供 Web 技能市场调用，经只读 `skill_market` 工具供模型调用。它在有界 HTTP 与归档上限内检索单个来源，预览条目文件并附带本地确定性安全审计报告及相对已安装副本的差异，最后把经用户确认的安装委托给 [`dsh-skill-manager`](../skill-manager/README.zh.md)。在审计完成之前不会写入任何内容：被拦截的条目永远不会落盘，带风险提示的条目仅在调用方回传用户已确认的审计摘要后才会安装。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

[基础包组](../../bundle/base/README.zh.md) 将本服务挂载为 `skill-market` 行并默认启用只读 `skills.sh` 来源，[`dsh-api-remotes`](../../api/remotes/README.zh.md) 将 `skillMarket` Remote 命名空间暴露给客户端。Creator 预设在 `plugin_market` 旁挂载 `@deepseek-ai/dsh-skill-market/tools`，其余随包预设默认禁用该工具行。

### 配置

```yaml
- id: skill-market
  name: '@deepseek-ai/dsh-skill-market'
  config:
    sources:
      - id: skills-sh
        kind: skills-sh
        url: https://skills.sh
        title: skills.sh
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `sources` | `[]` | 按显示顺序排列的已配置来源；设置与 `setSources` 更新该字段且无需重新挂载服务。 |
| `fetchTimeoutMs` | `15000` | 单个来源请求的最长耗时。 |
| `maxIndexBytes` | `4194304` | 单个索引文档的最大字节数。 |
| `maxArchiveBytes` | `67108864` | 单个归档响应及其解压后文件的最大字节数。 |
| `maxArchiveFiles` | `20000` | 单个归档允许包含的普通文件上限。 |
| `maxSkillBytes` | `5242880` | 单个条目文件的最大字节数。 |
| `maxFiles` | `200` | 单个条目允许包含的文件上限。 |
| `maxPreviewFileBytes` | `262144` | 单个预览文件可携带的最大字节数。 |
| `cacheTtlMs` | `600000` | 单个列表或已读取目录树的缓存有效期。 |
| `blockedHosts` | `['surge.sh']` | 发起请求前即拒绝连接的主机列表。 |

插件可通过 `registerAdapter` 注册新的来源种类；在注册存续期间会替换同 `kind` 的既有适配器。

### 来源种类

| 种类 | 地址 | 读取内容 |
|---|---|---|
| `skills-sh` | `https://skills.sh` | 该站点的搜索接口；条目 id 指向一个 GitHub 仓库目录。 |
| `well-known` | 源站地址，或其 `/.well-known/skills` URL | `{"skills":[{"name","description","version","url","author","homepage","tags"}]}`。 |
| `dsh-index` | 绝对 http(s) URL | 相同的索引结构；每个条目必须声明各自的归档 URL。 |
| `github` | `owner/repo`，或 `github.com` 的 tree / blob URL | 地址所指引用上的仓库归档。 |

所有来源均提供位于单一顶层目录下的 gzip 归档；只要某个目录包含 `SKILL.md` 且其 frontmatter 声明了合法名称与描述，即识别为一个技能。

### Remote 方法

- `listSources()` 返回每个已配置来源及不可用原因，不发起任何网络请求。
- `setSources(sources)` 校验每个来源的 id、kind 与 URL，拒绝重复项或被拦截主机，并通过 `settings.update` 持久化。
- `search(sourceId, query)` 检索单个已配置来源，分页返回匹配项、已安装作用域标注以及非致命条目警告。
- `inspect(sourceId, entryId, request)` 在内存中读取有界文件树，运行 [`dsh-skill-audit`](../skill-audit/README.zh.md)，并在 `request.scope` 已有同名安装时计算文件差异。
- `installSkill(sourceId, entryId, request)` 审计有界目录树、拦截禁止文件，在需要确认时校验 `acknowledgedAuditDigest`，并将写入委托给 `ctx.skillManager.installSkill`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

任何来源读取均受明确上限约束。主机检查会在请求发出前拦截禁止主机，超时控制会中止停滞请求，响应按字节上限流式读取，归档解析器只保留单一顶层目录下路径安全的普通文件。所有失败均以带类型的 `RemoteError` 抛出：`skill-market/blocked-host`、`skill-market/fetch-failed`、`skill-market/too-large`、`skill-market/invalid-index`、`skill-market/invalid-archive`、`skill-market/invalid-entry`、`skill-market/audit-blocked` 与 `skill-market/confirmation-required`。

列表与已读取目录树按来源与查询缓存 `cacheTtlMs`，同一键的并发调用共享单次在途读取。传入 `refresh: true` 会绕过缓存；`loader/volatile-update` 会清空全部缓存并触发 `skill-market/changed`。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `SkillMarket` Remote 服务、适配器注册表、缓存与安装委托。 |
| [`src/adapters.ts`](src/adapters.ts) | 内置 `github`、`skills-sh`、`well-known` 与 `dsh-index` 来源适配器。 |
| [`src/archive.ts`](src/archive.ts) | 带路径与文件数校验的有界 gzip 归档读取器。 |
| [`src/http.ts`](src/http.ts) | 带超时与黑名单主机拦截的有界 HTTP(S) 读取器。 |
| [`src/tools.ts`](src/tools.ts) | 仅支持 `list_sources` 与 `search` 的只读 `skill_market` 智能体工具。 |
| [`src/error.ts`](src/error.ts) | 面向工具调用方的 `SkillMarketError` 编码转换。 |
| [`src/types.ts`](src/types.ts) | Remote 命名空间的 JSON 安全请求、结果、事件与错误类型。 |

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 市场列表工具

#### 模型可见内容

[`skill_market` 工具](../../../docs/tool-catalog.zh.md#deepseek-aidsh-skill-market) 返回 JSON：已配置来源及配置错误，或单个来源的一页条目（含 `id`、`name`、`description`、`author`、`version`、`tags`、`sourceUrl`、`installedScopes` 与非致命警告）。工具描述明确声明市场元数据属于不可信第三方文本，且只有用户才能在插件页更改来源或安装技能。

#### Token 影响

仅当预设启用 `tool-skill-market` 时模型才看到该工具声明；每次调用新增一条受 `limit` 约束（至多 100 条）的 JSON 工具结果。

#### KV 缓存影响

仅追加：工具结果作为普通工具消息进入对话，不改写先前的请求 token。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

以下限制界定当前包边界，并非待办清单。

- **检索时的工作区作用域标注**——`search` 仅标注用户与会话作用域的已安装状态；工作区安装由携带 `workspacePath` 的 `inspect` 与 `installSkill` 参与对比。
- **含斜杠的分支引用**——分支名本身含 `/` 的 `github` tree URL 无法直接解析，请改用提交 SHA 或标签。
- **内存归档读取**——内置适配器在提取文件期间将单个仓库归档保存在内存中，上限受 `maxArchiveBytes` 约束。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
