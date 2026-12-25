---
description: "KV-cache-safe baseline memory injection, dual-track background auto-extraction, static prompt guidance, and four memory tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-memory

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-tool-memory` connects `ctx.memory` to the agent loop without invalidating the KV Cache prefix mid-session. It tracks baseline state via a host-only `memoryBaseline` session projection, injects a frozen `<system-reminder>` snapshot once at session start and again only after `compaction/summary`, registers the four static-schema tools (`memory_search`, `memory_read`, `memory_write`, `memory_delete`), contributes a static `tool:memory` prompt section, and runs a dual-track background auto-extractor on idle turn intervals and compaction summaries.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin after `memory`, `tools`, `systemPrompt`, `sessionProjections`, `workingDirectory`, and `agents`. Optional `llm` and `sessionQuery` services enable background auto-extraction; when either is absent, extraction skips cleanly.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `injectBaseline` | `true` | Inject the frozen `MEMORY.md` baseline once per session and after `compaction/summary` |
| `maxSearchResults` | `10` | Hard upper bound on `memory_search` hits (integer `>= 1`) |
| `autoExtract.enabled` | `true` | Enable dual-track background extraction |
| `autoExtract.everyTurns` | `6` | Minimum completed turns between idle-triggered extractions (integer `>= 1`) |
| `autoExtract.minTranscriptChars` | `800` | Minimum formatted transcript length before calling the extractor model (integer `>= 1`) |
| `autoExtract.provider` | `""` | Explicit provider route override; empty reuses the session's last answered route |
| `autoExtract.model` | `""` | Explicit model id override; empty reuses the session's last answered route |
| `autoExtract.maxTokens` | `1024` | Max output tokens for extraction requests (integer `>= 1`) |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/projection.ts`](src/projection.ts) | Host-only `memoryBaseline` projection folding `memory-baseline`, `compaction/summary`, `turn/end`, and `assistant/message` |
| [`src/tools.ts`](src/tools.ts) | `memory_search`, `memory_read`, `memory_write`, and `memory_delete` definitions built with `defineTool` |
| [`src/extractor.ts`](src/extractor.ts) | Dual-track background auto-extractor with fail-closed JSON parsing, per-session concurrency lock, and abortable disposal |
| [`src/index.ts`](src/index.ts) | Loader entry (`name`, `inject`, `Config`, `apply`), static `tool:memory` section, and `agent/pre-step` injector |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Memory group map](../README.md) — overview of all four packages in `packages/memory`.
- [Memory service seam](../memory/README.md) — branded types, `MemoryBaselineSource`, and Muse governance rules.
- [Local memory provider](../memory-local/README.md) — storage backend backing `ctx.memory`.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### System prompt guidance

#### What the model sees

The static `tool:memory` section is registered at `TOOL_MEMORY` order with variable interpolation disabled and a fixed retirement notice (`Persistent memory tools are no longer available in this session.`).

##### Static section template

```markdown
Persistent memory tools are available: `memory_search`, `memory_read`, `memory_write`, and `memory_delete`.
Frozen baseline memory entries may appear once at session start or after compaction; treat `[stale: ...]` entries as unverified and check the underlying files before relying on them.
Use `memory_write` only for durable cross-session facts (user preferences, explicit corrections, stable project conventions, external references). Do not store transient errors, ports, session ids, or temporary progress notes.
```

#### Token effect

Fixed one-time system-prompt cost whenever the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin remains loaded; the text contains no dynamic variables or session-specific paths.

### Baseline reminder injection

#### What the model sees

On the first accepted step of a session (and the first accepted step after `compaction/summary`), when `injectBaseline` is `true` and the rendered index is non-empty, one durable `user/message` with `source.kind = "memory-baseline"` is prepended to the step's entering messages.

##### Reminder wrapper

```markdown
<system-reminder>
The following persistent memory index is a frozen session baseline. Verify any entry marked `[stale: ...]` before acting on it. Use `memory_search`/`memory_read` for details and `memory_write`/`memory_delete` to update.

<rendered MEMORY.md baseline>
</system-reminder>
```

#### Token effect

Paid once per session start and once per compaction cycle, bounded by the provider's `maxIndexBytes` per scope.

#### KV Cache effect

Append-only and prefix-preserving: mid-session `memory_write` or `memory_search` calls never mutate or re-inject the baseline on subsequent steps.

### Memory tools

#### What the model sees

The model receives four static tool definitions: `memory_search`, `memory_read`, `memory_write`, and `memory_delete`. Read-only `memory_search` and `memory_read` declare `isConcurrencySafe: () => true`.

#### Token effect

Fixed declaration cost on requests where these tools are visible, plus compact line-oriented text results for each invocation.

#### KV Cache effect

Prefix-stable while registrations and restrictions are unchanged; tool call results append to the conversation tail without modifying earlier messages.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Process-local extraction watermarks** — `lastExtractedSeq` and `lastExtractedTurn` live in a `WeakMap<Session, ...>` per process rather than emitting a new durable session event.
- **No mid-turn baseline refresh** — newly written memories become visible immediately via `memory_search`/`memory_read`, but do not update the frozen baseline reminder until the next `compaction/summary` or a new session.
- **Fail-closed JSON extraction** — malformed extractor outputs are logged and dropped without retrying.
