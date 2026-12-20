# MCP tool discovery prompt cost

English | [中文](README.zh.md)

## Summary

Compare `eager`, `on-demand`, and `search` with the same 50 synthetic MCP tools. The benchmark captures real AgentLoop requests, measures their system text and tool definitions as UTF-8 JSON bytes, and reports the repository's token estimate separately. It also completes one selected tool call after discovery and loading. No provider token usage, task completion rate, network latency, or Windows filesystem behavior is measured.

## Table of Contents

- [Run](#run)
- [Measurements](#measurements)
- [Dev Note](#dev-note)

<a id="run"></a>

## Run

Build the workspace libraries first using the repository's [build workflow](../../docs/development.md#typescript-project-layout). From the repository root, compile the worker and run its focused benchmark:

```sh
node node_modules/tsdown/dist/run.mjs --config-loader native --config benchmarks/tsdown.config.ts --filter mcp-tool-discovery
node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts benchmarks/mcp-tool-discovery/prompt-cost.bench.ts
```

Each mode runs in a fresh plain-Node child with a 30-second liveness deadline. The worker verifies that production package imports resolve to built JavaScript. The test prints all three reports and the search/eager and search/on-demand byte ratios; the required benchmark lane also discovers this case automatically.

<a id="measurements"></a>

## Measurements

[workload.ts](workload.ts) fixes the tool count and ratio budget; [fixture.ts](fixture.ts) supplies ordinary nested report schemas through the production MCP bridge. The real loader, tool pipeline, and AgentLoop prepare the requests. The synthetic model adapter issues a search, loads one raw name, and calls the selected tool across successive steps; eager mode starts with the call, and on-demand mode starts with loading.

| Field | Measurement |
|---|---|
| `initial.systemBytes` | UTF-8 bytes of the initial request's system text |
| `initial.toolSchemaBytes` | UTF-8 bytes of the actual tool schema array serialized as JSON |
| `initial.payloadBytes` | UTF-8 bytes of JSON `{system, tools}`, including JSON escaping and framing |
| `initial.estimatedTokens` | Existing token-meter heuristic for system messages and tool definitions; not provider usage |
| `selected` | The same metadata measurements for the request that can call the selected tool |
| `requests` / `calls` | Completed model requests and MCP fixture callbacks, confirming that the measured workflow ran |

Search's initial `payloadBytes` must be at most 25% of eager mode's value for this fixed workload. This is a 75% byte-reduction requirement, not a token or latency guarantee. The selected request contains one loaded remote definition in either lazy mode; discovery and load results remain in conversation history but are outside this metadata-only measurement. Server instructions, resource tools, unrelated profile prompts, and provider-specific serialization are also excluded. The [owning Agent Note](../../.agents/notes/implemented/testing/2026-12-06-mcp-discovery-prompt-cost.md) records the measurement choice and limitations.

<a id="dev-note"></a>

## Dev Note

None.
