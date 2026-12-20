---
description: "Optional Windows PowerShell discovery for scoped MCP tools and resources, including invocation approval and process cleanup."
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-pwsh

English | [中文](README.zh.md)

## Summary

This optional plugin mounts a read-only `mcp:` PowerShell drive for the persistent `pwsh` tool. It lists caller-visible MCP metadata, reads selected schemas, and calls already admitted tools through Harness policy, approval, and nested audit. MCP credentials remain with the existing Host clients. The Windows implementation uses built-in PowerShell, .NET, and named pipes; it requires no additional driver or Rust/C++ build toolchain.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Follow the [Windows MCP guide](../../../docs/user/guide/mcp-pwsh.md) to select the optional overlay. A custom composition needs `tools`, a native tool registry, the local `subprocess` provider, a PowerShell terminal backend, `tool-pwsh-persistent`, and configured MCP clients. Remote invocations require `user-approval` and a user-facing answerer. Resource operations additionally use `mcp-resources` and its existing public tools.

```yaml
- name: '@deepseek-ai/dsh-mcp-pwsh'
  config:
    discoveryMode: filesystem
```

Use `toolLoading: search` on each MCP server for bounded discovery. This adapter does not change a server's loading mode or publish all schemas. `discoveryMode: legacy` disables this adapter's hooks and instructions; existing MCP tools remain governed by their original configuration.

| Setting | Default | Meaning |
|---|---:|---|
| `trustedReadOnlyTools` | `{}` | Host-reviewed exact server/raw-tool allowlist; skips only the bridge's additional one-shot approval |
| `relayCommand` | `powershell.exe` | Trusted Host-side relay executable |
| `maxRequestBytes` | 65,536 | Complete UTF-8 request JSON plus LF |
| `maxResponseBytes` | 262,144 | Complete UTF-8 response JSON plus LF |
| `maxCalls` | 100 | Requests per command, including metadata and rejected requests |
| `requestTimeoutMs` | 60,000 | Pipe request/response deadline, including approval wait |
| `leaseTimeoutMs` | 300,000 | Maximum MCP authority lifetime within one command |
| `startupTimeoutMs` | 30,000 | Relay and Provider initialization budget |
| `connectTimeoutMs` | 15,000 | Native pipe connection budget |
| `graceMs` | 1,000 | Managed relay termination grace |

### Discovery and execution

`Get-ChildItem mcp:\tools` lists visible servers; server directories return one bounded tool page. `Find-McpTool` supports literal queries and continuation cursors. `Get-McpToolSchema` and tool JSON files return complete schemas without loading tools. Path components encode exact UTF-8 names as opaque hexadecimal identifiers, and entries retain their original display names. Use returned paths rather than constructing them from names.

Load selected raw tool names through the existing server `load_tools` entry. Only a later model step can invoke them through `Invoke-McpTool`. The Host checks the exact loaded definition and the current step again when dispatch begins. Every invocation goes through the existing policy and guard pipeline. By default it also requires one-shot approval. A Host-reviewed `trustedReadOnlyTools: { serverName: [raw_tool_name] }` selection skips only that additional bridge approval; it never skips normal policy, current-step admission, definition validation or nested audit. A server-provided read-only hint is not authority. Unlisted calls require live approval support and reject an unattended `never` approval policy.

The `mcp:\resources` tree lists caller-visible resource servers and explicit resource metadata. `Find-McpResource` returns one server-owned page, and `Get-McpResource` explicitly reads an opaque URI. Resource requests use the existing resource tools with the same step admission, approval, cancellation, and audit. Binary contents remain base64 envelopes. Use `-AsJson` on invoke/read commands when the returned JSON representation matters.

### Failure and cleanup

Only the current `pwsh` command owns an execution lease. Ending the command revokes it and drains accepted nested work; an idle shell or background job has no standing MCP authority. Duplicate IDs, excess requests, malformed messages, and lost peers fail closed. Cancellation or a lost response does not establish that a remote write rolled back: inspect the recorded tool outcome and current remote state before retrying.

A non-FullLanguage shell, missing executable, or failed Provider initialization reports that filesystem discovery is unavailable and retains the original search/load path. The plugin does not change language mode, ExecutionPolicy, sandbox policy, or ACL grants on workspace files. Loading it into a previously used shell restarts that shell before trusted initialization. Unloading or replacing it closes its relay and resets its owned PowerShell state.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Host ownership and Windows IPC</summary>

The [MCP client directory](../mcp-client/README.md) publishes detached metadata for each current connection generation. The PowerShell bridge uses the [persistent command lifecycle](../../shell/tool-pwsh-persistent/README.md) to bind Agent, parent execution, model step, cancellation, and audit on the Host. The shell supplies only selectors, correlation IDs, and JSON arguments.

A managed Host-side PowerShell relay owns one randomly named pipe and one verified terminal process. Native creation requests the first instance and rejects remote clients. The relay reads the logon SID from the Windows token before creating the pipe. Its DACL grants that SID precise data rights without granting pipe-instance creation; a Low integrity label is intended to permit the restricted-token client. Both ends verify OS process identities, and retained process handles prevent PID reuse from authorizing a replacement. The relay receives no MCP client, transport headers, OAuth tokens, or configuration environments. Its stdio envelopes add at most 256 bytes to the configured pipe frame budget.

The Provider is compiled in memory through `Add-Type`. Dynamic types cannot be unloaded from a PowerShell process, so replacement closes the owned shell. It is a PowerShell namespace, not an operating-system filesystem: native tools such as `rg` cannot open `mcp:` paths.

</details>

<a id="dev-note"></a>
## Dev Note

None.

<a id="model-experience"></a>
## Model Experience

### System prompt and PowerShell results

#### What the model sees

The optional `MCP discovery in PowerShell` prompt explains bounded navigation, explicit schema reads, loading, later-step invocation, and fallback. No new model tool definition is registered. Discovery and command results reach the model through the ordinary logged `pwsh` result. Nested execution and approval records remain in the Session audit, and child-provided deferred contexts and turn conclusions propagate to the outer result. The following instructions show the default empty allowlist. Configuring reviewed read-only entries changes the invocation sentence to explain Host policy; it does not publish the allowlist as executable shell authority.

##### Discovery instructions

```markdown
## MCP discovery in PowerShell

Use Get-ChildItem mcp:\tools to list visible MCP servers. Find-McpTool -Server <name> -Query <literal text> returns a bounded page; continue with its NextCursor. Get-McpToolSchema -Server <name> -Name <raw tool name> reads the full JSON schema. The same schemas are readable through Get-Content in the mcp: drive; directory entries include the original names.

Load selected raw names with the server's existing load_tools tool. Starting with the next model step, Invoke-McpTool -Server <name> -Name <raw tool name> -ArgumentsJson '<JSON object>' calls an admitted tool and asks for approval. The mcp: drive is read-only. Discovery does not load or execute tools.

Get-ChildItem mcp:\resources lists resource servers. Find-McpResource -Server <name> lists a metadata page; add -Templates to list URI templates, or -Cursor to continue a page. Get-McpResource -Server <name> -Uri <uri> explicitly reads a resource and asks for approval. Resource directory entries contain metadata, not their contents. If PowerShell reports that this provider is unavailable, use the existing MCP search/load and resource tools.
```

#### Token effect

The prompt adds a fixed instruction cost. MCP server loading modes retain their original schema costs; `search` avoids a full initial catalog. Only selected directory pages, schemas, resource reads, and invocation output add result text. Byte budgets reject an oversized complete response rather than returning truncated JSON.

#### KV Cache effect

Enabling or disabling the adapter changes its prompt section. Directory reads append tool history; they do not rewrite the initial tool definitions. Loading a tool changes declarations at the next model step under the existing MCP loading rules.

## Known Limitations and Deferred Work

- Windows PowerShell 5.1, Windows ACL/Low-integrity access, ConPTY cancellation, and native pipe handle cleanup require Windows integration validation. Portable PowerShell tests exercise the in-memory Provider and protocol without establishing those OS guarantees.
- FullLanguage may be unavailable under `read-only`, AppLocker, or WDAC; the search/load fallback remains available.
- PTC roots do not expose these native directory bindings. The adapter supports local Windows subprocess and terminal providers; it does not implement SSH forwarding, ProjFS, system-wide mounts, or same-step discovery-and-invoke.

Run the native pipe checks on Windows from the repository root:

```powershell
pnpm exec vitest run packages/mcp/mcp-pwsh/tests/windows-native.spec.ts
```

The four cases use system Windows PowerShell 5.1 to verify a separate client's JSON round trip, actual pipe ACL and integrity label, both OS PID checks, name collision rejection, and handle cleanup. Non-Windows hosts skip these cases; Windows failures remain failures. These checks do not establish restricted-token access or the full ConPTY Provider and approval flow, which still need target-machine validation.
