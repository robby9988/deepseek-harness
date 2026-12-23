---
description: "Opt-in Windows On-device Agent Registry discovery with exact launch pinning and managed MCP lifetimes."
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-windows-registry

English | [中文](README.zh.md)

## Summary

This optional Cordis plugin discovers explicitly selected Windows On-device Agent Registry (ODR) entries and registers their reviewed stdio commands with `mcp-manager`. It defaults to bounded tool search. An installed registry entry alone never grants permission to start a server.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Mount this plugin with the local `subprocess` provider and `mcp-manager`. Set an explicit working directory and copy each reviewed registry entry's exact command and argument array into the selection. The following is a configuration template; replace the paths and registry name with values reviewed on the target machine.

```yaml
- name: '@deepseek-ai/dsh-mcp-windows-registry'
  config:
    cwd: 'C:\AgentWorkspace'
    dialect: mcp
    server:
      registryName: com.example.notes
      serverName: notes
      command: 'C:\Program Files\Example\notes-mcp.exe'
      args: ['--stdio']
    toolLoading: search
```

Omitting `server` or setting it to `null` keeps discovery inactive. Use one Loader row per selected server so each can be configured, disabled and unloaded independently. When a server is selected, `command: odr.exe` runs `odr mcp list`; choose `dialect: legacy` explicitly for an installed preview implementing `odr list`. The adapter does not try commands speculatively. The [Microsoft ODR CLI reference](https://learn.microsoft.com/en-us/windows/ai/mcp/odr-tool) and [host quickstart](https://learn.microsoft.com/en-us/windows/ai/mcp/quickstart-mcp-host) describe these evolving preview interfaces; verify the installed Windows build, registry CLI, package identity and permissions before enabling the plugin.

`timeoutMs` defaults to 10,000, `shutdownTimeoutMs` to 5,000, `graceMs` to 1,000, `maxBytes` to 262,144 and `maxServers` to 256. Listing must return complete bounded JSON. The adapter accepts only resolved `manifest.server.mcp_config` stdio commands; duplicate names, unresolved variables, nonempty environment dictionaries and platform overrides are rejected. Keep credentials in the normal Host-owned MCP configuration when an entry requires those features.

<a id="understand-the-implementation"></a>
## Understand the implementation

This plugin owns the bounded registry subprocess, parsing, one selected launch and its registration lifetime. Its platform adapter stays internal instead of expanding the generic MCP client entry point. `mcp-manager` retains connection, reconnect, tool admission and cleanup ownership. Discovery lists metadata; only explicitly pinned selections are launched through the existing manager.

The selection is checked before publishing its registration. A missing entry, changed executable or argument, or occupied local server name rejects activation. A listing process must settle before registration; cancellation and plugin disposal abort pending discovery. Disabling the plugin unregisters its selected servers. Normal Harness tool policy and approvals still govern server calls. Pinning compares manifest command and argument strings; it does not pin executable bytes or a signing certificate. Prefer an absolute reviewed executable path; a relative command still resolves through the configured deployment environment.

<a id="dev-note"></a>
## Dev Note

None.

<a id="model-experience"></a>
## Model Experience

### Managed MCP discovery

#### What the model sees

The adapter contributes no prompt section or independent tool schema. With the default `search` mode, a registered server exposes its ordinary `mcp__<server>__search_tools` and `mcp__<server>__load_tools` tools. Tool search, loading and later-step execution retain the [MCP client's behavior](../mcp-client/README.md).

#### Token effect

Initial schema cost is the existing bounded search/load pair per selected server, rather than every discovered server's full tool catalog. Registry manifests are not inserted into the model context.

#### KV Cache effect

Loading or unloading a selected server changes the normal MCP declarations. Registry listing itself does not rewrite model messages or tool history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- ODR and Windows Agent Connectors are preview integrations. This package supports the documented JSON stdio form, not every MCPB manifest variant, registry GUI or future protocol.
- It does not install Windows features, register applications, acquire credentials, request elevated access or grant package identity. Unsupported platforms and CLI dialects fail explicitly.
- The real Loader test exercises managed MCP startup and removal with only the external registry listing substituted; Windows registry discovery still requires target-machine validation.
