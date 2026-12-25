---
description: "Prefix-cache-aware recallable compaction backend producing frozen index stubs and a single mutable working-memory state checkpoint."
kind: "package-reference"
---

# @deepseek-ai/dsh-compact-recallable

English | [中文](README.zh.md)

## Summary

This package implements the `ctx.compaction` seam as a prefix-cache-aware, recallable compaction backend. Instead of rewriting one monolithic head summary on every compaction pass, it partitions newly stale history into balanced chunks summarized into frozen index stubs, followed by one mutable state checkpoint covering decisions, constraints, and next steps. Every checkpoint ends with a deterministic code-assembled footer referencing its `compaction/summary` seq so `@deepseek-ai/dsh-tool-recall` can retrieve originals verbatim from the durable session log.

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

Mount this backend together with `dsh-session-query` and optionally `@deepseek-ai/dsh-tool-recall` when long sessions benefit from stable prompt-cache prefixes and lossless in-session history recall.

### Smallest working composition

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-projection'
- name: '@deepseek-ai/dsh-token-meter'
- name: '@deepseek-ai/dsh-session-query-sqlite'
- name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
- name: '@deepseek-ai/dsh-compact-recallable'
- name: '@deepseek-ai/dsh-tool-recall'
```

### Configuration

All settings are optional. Pressure, retention, model overrides, and retry fields match `@deepseek-ai/dsh-compaction-basic`; four additional fields govern chunking and stub context:

| Field | Default | Meaning |
|---|---|---|
| `chunkTokens` | `8000` | Target token budget per frozen index chunk; integer `>= 256` and `>= stubTokens * 2`. |
| `stubTokens` | `250` | Maximum output token budget per frozen index stub; integer `>= 64` with `stubTokens / chunkTokens <= 0.25`. |
| `stateMaxTokens` | `2048` | Maximum output token budget for the mutable state checkpoint; integer `>= 128`. |
| `recentStubsContext` | `2` | Number of most recent committed stubs passed to new stub calls for continuity; integer `>= 0`. |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Projection and async history reads

A private `recallableCompaction` projection on `ctx.sessionProjections` incrementally tracks open turn state, unmatched `compaction/start` metadata, `session/end-seed`, answered model route, system head seq, turn start seqs, committed checkpoint metadata, and the latest state-class `compaction/summary` seq. No production module calls deprecated synchronous session event readers; full transcript reads run asynchronously through `ctx.sessionQuery.readSession()`.

### Two-phase execution and crash recovery

Each pass runs Phase 1 off-surface: all non-code-only stub summarizations and the mutable state rewrite run concurrently, while recall-only chunks (exclusively `history_read`/`history_search` calls and results) and failed stub LLM calls produce deterministic code-only pointer stubs without aborting the pass. An inflation guard compares total estimated replacement tokens against the replaced span's route-priced tokens; when replacement is not strictly smaller, automatic pressure closes cleanly without mutating the surface and manual `compactNow` throws `ManualCompactionError('summary')`. Phase 2 commits stubs left-to-right and the state checkpoint last, pairing each `compaction/summary` immediately with its replacement `user/message` carrying a code-assembled footer. If a prior pass crashed mid-commit leaving committed stubs without a trailing state checkpoint, the next pass reads the latest logged state-class `compaction/summary` as its merge base and commits the remaining span unconditionally.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecallableCompactionEngine` service, automatic pressure/model-switch/overflow listeners, and public entry-point dispatch |
| [`src/config.ts`](src/config.ts) | Load-time validation and routed-model policy resolution |
| [`src/projection.ts`](src/projection.ts) | Incremental `recallableCompaction` session projection |
| [`src/planner.ts`](src/planner.ts) | Frozen-aware range selection, balanced turn-snapped chunking, and recall-only detection |
| [`src/summarizer.ts`](src/summarizer.ts) | Shared-prefix stub and state LLM requests, code-only pointer bodies, and footer attachment |
| [`src/transaction.ts`](src/transaction.ts) | Two-phase concurrent execution, inflation guard, atomic left-to-right commit, and crash recovery |
| [`src/types.ts`](src/types.ts) | Public configuration and resolved budget vocabulary |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compaction seam](../compaction/README.md) — shared `CompactionEngine` service, footer helpers, and transcript renderer.
- [Recall tools](../tool-recall/README.md) — `history_read` and `history_search` consumers over logged checkpoints.
- [Basic compaction backend](../compaction-basic/README.md) — single-checkpoint reference backend on the same seam.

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

### Conversation history

#### What the model sees

After compaction, the model sees `[system][stubs…][state][tail]`. Previously committed frozen index stubs stay byte-identical across passes. Each stub ends with `[checkpoint c<summarySeq>: shadows conversation span #<start>–#<end>; originals retrievable via history_read]`, and the single mutable state checkpoint ends with `[state checkpoint c<summarySeq>: shadows conversation span #<start>–#<end>; originals retrievable via history_read]`.

#### Token effect

The inflation guard ensures automatic passes commit only when total estimated replacement tokens are strictly below the replaced span's route-priced tokens. Each stub is bounded by `stubTokens` and the state checkpoint by `stateMaxTokens`.

#### KV Cache effect

Committed frozen stubs never change or re-enter later compaction regions, so cache invalidation begins at the superseded state checkpoint instead of position zero.

### Auxiliary summarizer requests

#### What the model sees

Stub calls receive the fixed preamble below, the byte-identical pass-start state checkpoint as background, prior stub `Keywords:` lines, recent committed stubs, and the target chunk transcript. The state call receives the fixed state preamble, the prior state checkpoint, and all newly staled conversation events.

##### Stub preamble

```markdown
Write a terse chronological index entry for ONLY the conversation chunk in the final user message.
Include 2-3 concise lines describing what happened, followed by one line starting with `Keywords:` listing low-frequency literal anchors (exact error strings, config keys, file paths, numeric values).
Do not summarize the background state checkpoint. Do not repeat keywords already listed under previously indexed keywords unless newly changed. Do not write any checkpoint footer or pointer.
Return only the index entry text. Do not call tools or mention compaction.
```

##### State preamble

```markdown
Produce the updated working-memory state checkpoint merging still-current facts from the prior state checkpoint (when provided) with the newly staled conversation below.
Merge instead of restating: keep active goals, decisions and rationale, constraints, exact paths, commands, error strings, values, current state, open questions, and next steps. Drop stale facts.
Do not write any checkpoint footer or pointer. Return only the checkpoint text. Do not call tools or mention compaction.
```

#### Token effect

Each non-code-only stub chunk and the trailing state rewrite issue one `ctx.llm.stream()` request with `purpose: 'compaction'`, bounded by `stubTokens` and `stateMaxTokens` respectively. Recall-only chunks issue zero LLM calls.

#### KV Cache effect

All sibling stub calls in a pass share the identical fixed preamble and pass-start state checkpoint prefix so providers supporting prefix caching can reuse it across concurrent chunk requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Long sessions accumulate frozen stubs** — the stub prefix grows linearly with compacted history; code-only stub rollup under prefix pressure is deferred.
- **Guard deferral leaves context uncompacted temporarily** — when a candidate replacement is not strictly smaller than the replaced span, automatic pressure defers until more stale history accumulates.
- **Heuristic token pricing governs the guard** — replacement estimates use `ctx.tokenMeter`'s fixed heuristic, which can underprice CJK text or dense JSON schemas relative to provider tokenization.
- **Single-node explicit regions** — `compactRegion` always emits a single state-class replacement for the requested span rather than chunking it into frozen stubs.
- **No echo detection or periodic state refresh** — duplicate phrasing between stubs and state or gradual drift across many passes are deferred until measured on long-horizon benchmarks.
