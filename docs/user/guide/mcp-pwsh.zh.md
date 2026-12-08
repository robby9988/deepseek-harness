# 在 Windows PowerShell 中发现 MCP 工具

[English](mcp-pwsh.md) | 中文

可选的 PowerShell 适配器允许 agent（智能体）通过 `mcp:` 浏览 MCP 工具，并仅读取任务所需的 schema。它使用现有的持久化 `pwsh` 工具。应在已配置 MCP 服务器的标准原生工具配置档中启用；适配器不会代你安装服务器或授予服务器访问权限。

## 启用适配器

在 Windows 上启动 Web 配置档时，传入[可选覆盖配置](../../../apps/cli/config/examples/mcp-pwsh.cordis.yml)：

```powershell
dsh web --patch "$PWD/apps/cli/config/examples/mcp-pwsh.cordis.yml"
```

请为会话选择 **Standard**。本示例整体替换发行包中的 Standard preset 声明，保留其其他工具并替换 PowerShell 行；Creator、PTC 和 Minimal 继续使用各自定义。补丁格式不会递归合并 `config.plugins` 列表。若已自定义 Standard，请先将修改的行合入自己的完整声明。MCP 专用覆盖配置与 Windows 自动化覆盖配置各自挂载一个终端服务，请勿叠加使用。

覆盖配置选择 PowerShell 终端后端和持久化工具，再启用 MCP 文件系统发现。它保留已配置的文件沙箱和审批策略。为相关 MCP 服务器行或 manager 条目设置 `toolLoading: search`，避免注入全部 schema。`eager` 服务器保留原有的工具定义开销。

所选 Shell 必须允许 `FullLanguage`、`Add-Type` 和本地管道。ConstrainedLanguage、缺失组件或初始化失败会产生明确的回退提示；此时使用服务器现有的 `search_tools` 和 `load_tools` 工具。在将适配器用于无人值守工作之前，需在目标 Windows 机器上验证 Windows PowerShell 5.1 和原生受限令牌管道行为。

## 发现工具

让 agent 通过其持久化 `pwsh` 工具执行以下命令，并将 `demo` 替换为已配置的服务器名称：

```powershell
Get-ChildItem mcp:\tools
$page = Find-McpTool -Server demo -Query 'lookup'
$page.Tools | Select-Object Name, Description, Path
```

每次结果都有大小上限。如果结果页包含 `NextCursor`，应携带相同查询继续读取：

```powershell
Find-McpTool -Server demo -Query 'lookup' -Cursor $page.NextCursor
Get-McpToolSchema -Server demo -Name employee_lookup
```

目录路径使用编码后的标识；将发现结果返回的 `Path` 传给 `Get-Content`。对象属性保留原始名称。该驱动器支持 PowerShell 导航和读取，不支持 `rg`、Win32 文件路径、递归导出或文件修改。

## 加载后调用

agent 使用选定的原始名称调用服务器现有的 `mcp__demo__load_tools`。加载在下一模型步骤生效。在后续步骤中可使用：

```powershell
Invoke-McpTool -Server demo -Name employee_lookup -ArgumentsJson '{"email":"ada@example.test"}' -AsJson
```

Host 检查精确的工具定义并请求审批。审批与该次嵌套调用绑定；Shell 无法自行提供 Agent 身份、审批结论或凭证。尚未加载、超出作用域或不在当前模型步骤中的调用，会在远程操作开始之前失败。MCP 工具的只读注解不会绕过审批。管理员核对实际服务器与操作后，可在桥接器配置 `trustedReadOnlyTools: { demo: [employee_lookup] }`。这个精确允许列表仅免除桥接器额外的一次性提示；正常工具策略、作用域、模型步骤准入和审计仍然生效。列表之外的工具与所有资源读取继续要求明确审批。

## 显式读取资源

资源操作通过现有资源工具执行，并额外经过本适配器的逐次审批与当前模型步骤准入检查：

```powershell
Get-ChildItem mcp:\resources
Find-McpResource -Server demo
Find-McpResource -Server demo -Templates
Get-McpResource -Server demo -Uri 'docs://guide/start' -AsJson
```

应原样使用返回的资源 URI。资源页保留服务器的续页游标，二进制内容在结果中保持 base64 格式。发现过程不会创建本地副本，也不会把凭证附加到路径。

## 禁用或恢复

把适配器的 `discoveryMode` 设置为 `legacy`，或移除其覆盖配置，即可恢复原来的 MCP 发现配置。卸载适配器会关闭中继并重置其 PowerShell 会话。如果把适配器加入已使用过的持久化 Shell，该 Shell 会先重启再初始化，agent 随后重试命令。

每次 `pwsh` 调用返回时，MCP 权限就会结束。空闲 Shell 或后台进程无法继续调用工具。超时或丢失响应可能导致远程写入结果未知；重试前应检查 Session 的嵌套工具结果及外部系统状态。[包参考](../../../packages/mcp/mcp-pwsh/README.zh.md)列出了预算与兼容性限制。
