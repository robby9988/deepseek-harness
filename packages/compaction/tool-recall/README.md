---
description: "Model-facing history_read and history_search tools for lossless, read-only in-session recall of compacted checkpoints."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-recall

English | [中文](README.zh.md)

## Summary

This package registers two read-only, concurrency-safe model tools — `history_read` and `history_search` — plus the static `tool:recall` system-prompt section. Both tools read the durable session log asynchronously via `ctx.sessionQuery.readSession()` so the model can inspect shadowed spans of any committed `compaction/summary` checkpoint, including spans shadowed only by superseded state checkpoints (two-hop reachability), with zero sidecar storage.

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

Mount this plugin alongside `tools`, `systemPrompt`, and a `sessionQuery` provider (such as `dsh-session-query-sqlite`) so agents can recall original messages behind compacted checkpoint footers.

### Smallest working composition

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-query-sqlite'
- name: '@deepseek-ai/dsh-compact-recallable'
- name: '@deepseek-ai/dsh-tool-recall'
```

### Configuration

All settings are optional and validated at load time:

| Field | Default | Meaning |
|---|---|---|
| `maxReadChars` | `8000` | Maximum characters returned per `history_read` page; safe integer `>= 256`. |
| `defaultSearchLimit` | `10` | Default maximum hits returned by `history_search`; safe integer `>= 1`. |
| `maxSearchLimit` | `50` | Maximum allowed `limit` for `history_search`; safe integer `>= defaultSearchLimit`. |
| `snippetContextChars` | `160` | Target snippet window length around each literal match; safe integer `>= 20`. |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Pure log-backed recall

Neither tool maintains an index or sidecar cache. Each invocation reads the caller's session via `ctx.sessionQuery.readSession(exec.agent.session.id)` (non-agent callers are rejected with `RecallError` code `RECALL_AGENT_REQUIRED`). `history_read` resolves a committed `compaction/summary` event (rejecting missing seqs and orphaned `compaction/start` seqs with `RECALL_CHECKPOINT_NOT_FOUND`), renders its `shadowedSeqs` with `renderTranscriptEvents(..., { labelStateCheckpoints: true })` so superseded state checkpoints keep `[prior state checkpoint]` labels and their verbatim footers, and slices on UTF-16 surrogate-safe boundaries. `history_search` performs a case-insensitive literal scan across every committed `compaction/summary`'s shadowed span (or one specified checkpoint), reporting `scannedCheckpoints`, `scannedEvents`, `matched`, `truncated`, and a literal-search `hint` pointing at `history_read` when zero matches are found.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis plugin entry (`name`, `inject`, `Config`, `apply`, `RecallError`), `tool:recall` section, and tool registrations |
| [`src/config.ts`](src/config.ts) | Load-time validation and default resolution |
| [`src/errors.ts`](src/errors.ts) | `RecallError` subclass and stable error codes |
| [`src/recall.ts`](src/recall.ts) | Checkpoint id parsing, surrogate-safe pagination, and literal search helpers |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compaction seam](../compaction/README.md) — shared footer formatting/parsing and `renderTranscriptEvents`.
- [Recallable compaction backend](../compact-recallable/README.md) — produces frozen index stubs and state checkpoints referencing `history_read`.
- [Session query](../../session-query/session-query/README.md) — asynchronous replay-validated log reads.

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

### System prompt section

#### What the model sees

While this plugin is mounted, `tool:recall` is registered at `TOOL_RECALL` order with the static text below and a static retirement notice when unloaded.

##### Prompt section text

```markdown
Compacted history checkpoints end with a footer naming their checkpoint id (for example `[checkpoint c12: ...]` or `[state checkpoint c12: ...]`).
Use `history_search` for case-insensitive literal lookup across all shadowed spans (including spans behind superseded state checkpoints).
Use `history_read` with a checkpoint id and optional `offset` cursor to read the original conversation transcript verbatim.
```

#### Token effect

The static `tool:recall` section adds a small fixed prompt-token cost on every request; retirement replaces it only after the plugin is unloaded.

#### KV Cache effect

Because the section text and both tool definitions are static strings independent of compaction progress, they remain byte-identical across passes and preserve the cached prefix.

### History recall tools

#### What the model sees

The model can invoke `history_read` (`checkpoint`, optional `offset`, optional `limitChars`) and `history_search` (`query`, optional `checkpoint`, optional `limit`). Results return JSON strings containing rendered conversation transcript pages or literal snippet hits with coverage counts and a zero-match `hint`.

#### Token effect

Recalled output is capped by `maxReadChars` per `history_read` page and by `maxSearchLimit` hits of `snippetContextChars` characters per `history_search` call.

#### KV Cache effect

Tool results append as ordinary `tool/result` messages at the tail of the context, leaving the prior cached prefix untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Literal search only** — `history_search` performs case-insensitive literal substring matching; regex, structured JSON queries, and semantic search are deferred.
- **Full-log read per call** — each invocation calls `ctx.sessionQuery.readSession()` over the live session log without a sidecar FTS index.
- **Always-on registration** — the tools and prompt section remain registered even in short sessions that never compact; lazy registration is deferred.
- **Live session only** — cross-session recall is outside this package's scope.
