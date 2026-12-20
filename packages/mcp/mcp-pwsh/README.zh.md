---
description: "面向 Windows PowerShell 的可选 MCP 工具与资源发现，包括调用审批和进程清理。"
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-pwsh

[English](README.md) | 中文

## 概述

此可选插件为持久化 `pwsh` 工具挂载只读的 `mcp:` PowerShell 驱动器。它列出调用方可见的 MCP 元数据、读取选定的 schema，并通过 Harness 的策略、审批和嵌套审计调用当前步骤已准入的工具。MCP 凭证继续由现有 Host 客户端持有。Windows 实现使用系统自带的 PowerShell、.NET 和命名管道，无需额外驱动或 Rust/C++ 构建工具链。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

按照 [Windows MCP 指南](../../../docs/user/guide/mcp-pwsh.zh.md)选择可选覆盖配置。自定义组合需要 `tools`、原生工具 registry、本地 `subprocess` provider、PowerShell 终端后端、`tool-pwsh-persistent` 和已配置的 MCP 客户端。远程调用需要 `user-approval` 及面向用户的审批应答器。资源操作另外使用 `mcp-resources` 及其现有公开工具。

```yaml
- name: '@deepseek-ai/dsh-mcp-pwsh'
  config:
    discoveryMode: filesystem
```

为每个 MCP 服务器设置 `toolLoading: search`，即可使用有界发现。此适配器不会改变服务器的加载模式，也不会发布全部 schema。`discoveryMode: legacy` 会禁用适配器的钩子与指令；现有 MCP 工具仍遵循原来的配置。

| 设置 | 默认值 | 含义 |
|---|---:|---|
| `trustedReadOnlyTools` | `{}` | Host 审核的精确服务器／工具原名列表；仅免除桥接器额外的一次性审批 |
| `relayCommand` | `powershell.exe` | 受信任的 Host 侧中继可执行文件 |
| `maxRequestBytes` | 65,536 | 完整 UTF-8 请求 JSON 加 LF |
| `maxResponseBytes` | 262,144 | 完整 UTF-8 响应 JSON 加 LF |
| `maxCalls` | 100 | 每条命令的请求数，包括元数据和被拒绝的请求 |
| `requestTimeoutMs` | 60,000 | 管道请求／响应截止时间，包括审批等待 |
| `leaseTimeoutMs` | 300,000 | 单条命令内 MCP 权限的最长有效期 |
| `startupTimeoutMs` | 30,000 | 中继与 Provider 初始化预算 |
| `connectTimeoutMs` | 15,000 | 原生命名管道连接预算 |
| `graceMs` | 1,000 | 受管中继进程终止宽限期 |

### 发现与执行

`Get-ChildItem mcp:\tools` 列出可见的服务器；服务器目录返回一页有界工具结果。`Find-McpTool` 支持字面量查询和续页游标。`Get-McpToolSchema` 及工具 JSON 文件返回完整 schema，不加载工具。路径组件把精确的 UTF-8 名称编码为不透明的十六进制标识，条目保留原始显示名称。应使用返回的路径，而非自行拼接名称。

通过服务器现有的 `load_tools` 入口加载选定工具的原始名称。只有后续模型步骤才能通过 `Invoke-McpTool` 调用它们。Host 在开始分发时再次检查当前已加载的精确定义和模型步骤。每次调用均通过现有策略与 guard 流程，默认额外要求一次性审批。Host 审核的 `trustedReadOnlyTools: { serverName: [raw_tool_name] }` 选定项仅免除桥接器额外审批，不会跳过正常策略、当前步骤准入、定义校验或嵌套审计。服务器自报的只读提示不构成授权。列表之外的调用需要有效审批服务，并拒绝无人值守的 `never` 审批策略。

`mcp:\resources` 树列出调用方可见的资源服务器及显式资源元数据。`Find-McpResource` 返回一页由服务器定义的结果，`Get-McpResource` 显式读取不透明 URI。资源请求通过现有资源工具执行，遵循同样的步骤准入、审批、取消与审计。二进制内容保留为 base64 封装。需要保留返回值的 JSON 表示时，在调用／读取命令上使用 `-AsJson`。

### 失败与清理

只有当前 `pwsh` 命令拥有执行租期。命令结束会撤销租期，并等待已接收的嵌套工作完成；空闲 Shell 或后台作业没有长期 MCP 调用权限。重复 ID、超额请求、格式错误的消息和对端失联均以拒绝方式结束。取消或丢失响应并不代表远程写入已回滚：重试前应检查记录的工具结果及当前远程状态。

非 FullLanguage Shell、缺失可执行文件或 Provider 初始化失败时，会报告文件系统发现不可用，并保留原来的搜索／加载路径。插件不会改变语言模式、ExecutionPolicy、沙箱策略或工作区文件 ACL 授权。把插件加载到已经使用过的 Shell 时，会先重启该 Shell，再执行受信任初始化。卸载或替换插件会关闭中继并重置其拥有的 PowerShell 状态。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>Host 所有权与 Windows IPC</summary>

[MCP 客户端目录](../mcp-client/README.zh.md)为每个当前连接世代发布独立的元数据副本。PowerShell 桥通过[持久化命令生命周期](../../shell/tool-pwsh-persistent/README.zh.md)，在 Host 侧绑定 agent（智能体）、父执行、模型步骤、取消与审计。Shell 只提供选择条件、关联 ID 和 JSON 参数。

受管的 Host 侧 PowerShell 中继拥有一个随机命名管道和一个已验证的终端进程。原生创建请求首实例并拒绝远程客户端。中继在创建管道前从 Windows 令牌读取登录 SID。DACL 仅向该 SID 授予精确的数据权限，不授予管道实例创建权限；Low 完整性标签用于允许预期的受限令牌客户端访问。两端均验证操作系统进程身份，保留的进程句柄防止 PID 复用为替换进程授予权限。中继不会收到 MCP 客户端、传输 headers、OAuth token 或配置环境。其标准输入输出封装在配置的管道帧预算之外最多增加 256 字节。

Provider 通过 `Add-Type` 在内存中编译。动态类型无法从 PowerShell 进程卸载，因此替换时会关闭其拥有的 Shell。它是 PowerShell 命名空间，不是操作系统文件系统；`rg` 等原生工具无法打开 `mcp:` 路径。

</details>

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 系统提示与 PowerShell 结果

#### 模型看到的内容

可选的 `MCP discovery in PowerShell` 提示说明有界导航、显式 schema 读取、加载、后续步骤调用和回退。插件不会注册新的模型工具定义。发现与命令结果通过正常记录的 `pwsh` 结果传给模型。嵌套执行与审批记录保留在 Session 审计中，子调用提供的延后上下文和轮次结束标记会传递给外层结果。以下指令展示默认空允许列表。配置经过审核的只读条目后，调用说明会改为说明 Host 策略，不会把允许列表作为可执行权限交给 Shell。

##### 发现指令

```markdown
## MCP discovery in PowerShell

Use Get-ChildItem mcp:\tools to list visible MCP servers. Find-McpTool -Server <name> -Query <literal text> returns a bounded page; continue with its NextCursor. Get-McpToolSchema -Server <name> -Name <raw tool name> reads the full JSON schema. The same schemas are readable through Get-Content in the mcp: drive; directory entries include the original names.

Load selected raw names with the server's existing load_tools tool. Starting with the next model step, Invoke-McpTool -Server <name> -Name <raw tool name> -ArgumentsJson '<JSON object>' calls an admitted tool and asks for approval. The mcp: drive is read-only. Discovery does not load or execute tools.

Get-ChildItem mcp:\resources lists resource servers. Find-McpResource -Server <name> lists a metadata page; add -Templates to list URI templates, or -Cursor to continue a page. Get-McpResource -Server <name> -Uri <uri> explicitly reads a resource and asks for approval. Resource directory entries contain metadata, not their contents. If PowerShell reports that this provider is unavailable, use the existing MCP search/load and resource tools.
```

#### Token 影响

提示增加固定的指令开销。MCP 服务器的加载模式保留原有 schema 开销；`search` 避免初始全量目录。只有选定的目录页、schema、资源读取与调用输出增加结果文本。字节预算会拒绝过大的完整响应，不会返回截断的 JSON。

#### KV Cache 影响

启用或禁用适配器会改变对应提示节。目录读取追加工具历史，不会改写初始工具定义。加载工具遵循现有 MCP 加载规则，在下一模型步骤改变声明。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

- Windows PowerShell 5.1、Windows ACL／Low 完整性访问、ConPTY 取消及原生管道句柄清理需要 Windows 集成验证。便携 PowerShell 测试覆盖内存 Provider 与协议，不能据此认定这些操作系统保证成立。
- `read-only`、AppLocker 或 WDAC 下可能无法使用 FullLanguage；搜索／加载回退仍可用。
- PTC 根 registry 不暴露这些原生目录绑定。适配器支持本地 Windows subprocess 与终端 provider，不实现 SSH 转发、ProjFS、系统级挂载或同一步骤中的发现后立即调用。

在 Windows 的仓库根目录运行原生命名管道检查：

```powershell
pnpm exec vitest run packages/mcp/mcp-pwsh/tests/windows-native.spec.ts
```

四个用例使用系统 Windows PowerShell 5.1，验证独立客户端的 JSON 往返、实际管道 ACL 与完整性标签、双向操作系统 PID 校验、同名抢占拒绝和句柄清理。非 Windows 主机会跳过这些用例；Windows 上的失败会直接报告。这些检查不能证明受限令牌访问或完整的 ConPTY Provider 与审批流程，仍需在目标机器验证。
