# Discover MCP tools in Windows PowerShell

English | [中文](mcp-pwsh.zh.md)

The optional PowerShell adapter lets an agent browse MCP tools through `mcp:` and read only the schemas needed for its task. It uses the existing persistent `pwsh` tool. Enable it in a standard native-tool profile with configured MCP servers; it does not install or authorize any server for you.

## Enable the adapter

On Windows, pass the [optional overlay](../../../apps/cli/config/examples/mcp-pwsh.cordis.yml) when starting the Web profile:

```powershell
dsh web --patch "$PWD/apps/cli/config/examples/mcp-pwsh.cordis.yml"
```

Select **Standard** for the session. This example replaces the complete shipped Standard preset declaration, preserving its other tools and changing its PowerShell row; Creator, PTC and Minimal retain their own definitions. The patch format does not merge nested `config.plugins` lists. If you have customized Standard, merge the changed rows into your own complete declaration before using the example. Do not stack the MCP-only and Windows automation overlays: each mounts one terminal service.

The overlay selects a PowerShell terminal backend and the persistent tool, then enables MCP filesystem discovery. It preserves the configured file sandbox and approval policy. Set `toolLoading: search` in each relevant MCP server row or manager entry to avoid injecting all of its schemas. An `eager` server retains its original tool-definition cost.

The selected shell must permit `FullLanguage`, `Add-Type`, and the local pipe. ConstrainedLanguage, missing components, or failed initialization produces an explicit fallback message; use the server's existing `search_tools` and `load_tools` tools in that environment. Windows PowerShell 5.1 and native restricted-token pipe behavior need validation on the target Windows machine before enabling this adapter for unattended work.

## Discover a tool

Ask the agent to run these commands through its persistent `pwsh` tool, replacing `demo` with a configured server name:

```powershell
Get-ChildItem mcp:\tools
$page = Find-McpTool -Server demo -Query 'lookup'
$page.Tools | Select-Object Name, Description, Path
```

Each result is bounded. If the page has a `NextCursor`, pass it with the same query:

```powershell
Find-McpTool -Server demo -Query 'lookup' -Cursor $page.NextCursor
Get-McpToolSchema -Server demo -Name employee_lookup
```

Directory paths use encoded identifiers; use the `Path` returned by discovery with `Get-Content`. Original names remain available as object properties. The drive supports PowerShell navigation and reading, not `rg`, Win32 file paths, recursive export, or file modification.

## Load, then invoke

The agent calls the server's existing `mcp__demo__load_tools` with the selected raw names. Loading affects the next model step. In that later step it can use:

```powershell
Invoke-McpTool -Server demo -Name employee_lookup -ArgumentsJson '{"email":"ada@example.test"}' -AsJson
```

The Host checks the exact tool definition and asks for approval. Approval is tied to that nested call; the shell cannot provide its own Agent identity, approval, or credentials. Calls that are unloaded, out of scope, or absent from the current model step fail before the remote operation. A read-only annotation on an MCP tool does not bypass approval. Administrators may configure `trustedReadOnlyTools: { demo: [employee_lookup] }` on the bridge after reviewing the actual server and operation. That exact allowlist skips only the bridge's extra one-shot prompt; ordinary tool policy, scope, model-step admission and audit remain active. Unlisted tools and all resource reads retain explicit approval.

## Read resources explicitly

Resource operations execute through the existing resource tools, with this adapter's additional per-call approval and current model-step admission checks:

```powershell
Get-ChildItem mcp:\resources
Find-McpResource -Server demo
Find-McpResource -Server demo -Templates
Get-McpResource -Server demo -Uri 'docs://guide/start' -AsJson
```

Use the returned resource URI verbatim. Resource pages retain the server's continuation cursor, and binary contents remain base64 in the result. Discovery does not create local copies or attach credentials to paths.

## Disable or recover

Set the adapter's `discoveryMode` to `legacy` or remove its overlay to return to the existing MCP discovery configuration. Unloading the adapter closes its relay and resets its PowerShell session. If it is added to an already used persistent shell, that shell restarts before initialization and the agent retries its command.

MCP authority ends when each `pwsh` call returns. An idle shell or background process cannot continue invoking tools. A timeout or lost response can leave a remote write's outcome unknown; check the Session's nested tool result and the external system before retrying. The [package reference](../../../packages/mcp/mcp-pwsh/README.md) lists budgets and compatibility limits.
