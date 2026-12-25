---
description: "Abstract persistent memory service seam (ctx.memory), Git worktree workspace-key resolver, Markdown frontmatter codec, and Muse entropy governance rules."
kind: "package-reference"
---

# @deepseek-ai/dsh-memory

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-memory` defines the abstract `MemoryService` contract mounted at `ctx.memory`, the branded `MemoryId` and `MemoryWorkspaceKey` types, the `memory-baseline` message source augmentation on `@deepseek-ai/dsh-llm`, and pure helper functions for Git worktree canonicalization, Markdown frontmatter serialization, UTF-8 byte-bounded `MEMORY.md` indexing, anti-noise admission filtering, dual-track classification, and zero-hit decay checks.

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

Depend on `@deepseek-ai/dsh-memory` when implementing a persistent memory provider, registering model tools or human commands against `ctx.memory`, or reusing the pure codec and Muse governance helpers.

### Exported surface

The root entry exports `MemoryService` (default and named), `MemoryError`, branded constructors `MemoryId` and `MemoryWorkspaceKey`, and pure helpers `resolveWorkspaceKey`, `serializeMemoryEntry`, `parseMemoryEntry`, `renderMemoryIndex`, `evaluateNoiseAdmission`, `classifyAutoAdmission`, and `isEligibleForDecay`. The `./types` subpath exports type definitions and the `MessageSourceMap` augmentation without importing Cordis runtime classes.

### Workspace keys across worktrees

`resolveWorkspaceKey(cwd, fs?, signal?)` walks upward for `.git`. When `.git` is a file carrying `gitdir: <path>`, it resolves `commondir` inside that gitdir so the main repository and every linked Git worktree hash the same canonical shared `.git` path into one `MemoryWorkspaceKey`. Outside Git, it falls back to canonicalized `cwd`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Branded ids, lifecycle enums, DTO interfaces, and `MemoryBaselineSource` module augmentation |
| [`src/error.ts`](src/error.ts) | `MemoryError` extending `HarnessError` with stable failure codes |
| [`src/workspace-key.ts`](src/workspace-key.ts) | Git `.git` directory/worktree `commondir` resolution and canonical key hashing |
| [`src/codec.ts`](src/codec.ts) | Deterministic JSON-quoted YAML frontmatter codec and byte-bounded `renderMemoryIndex` |
| [`src/governance.ts`](src/governance.ts) | Anti-noise regex filter, `auto-high`/`auto-low` classifier, and decay predicate |
| [`src/index.ts`](src/index.ts) | Abstract `MemoryService` base class and re-exports |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Memory group map](../README.md) — overview of all four packages in `packages/memory`.
- [Local memory provider](../memory-local/README.md) — default Markdown and `StorageDomain` implementation.
- [Model memory tools](../tool-memory/README.md) — consumer that injects `memory-baseline` messages and exposes tools.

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

### Service seam and index format

#### What the model sees

This package registers no tools or prompts directly, while its `renderMemoryIndex` formatter defines the bullet lines that consumers embed inside baseline reminders: `- [<kind>] [pin] [auto] [stale: <reason>] <title>: <summary> (id: <id>)`, capped strictly in UTF-8 bytes with `_<N> additional memories searchable via memory_search_` when entries overflow.

#### Token effect

Zero tokens by itself; consuming plugins bound their rendered baseline indices with `maxIndexBytes`.

#### KV Cache effect

Prefix-neutral on its own because `MemoryService` sends no requests; deterministic sorting by `pinned`, `kind`, `hitCount`, `updatedAt`, and `id` keeps serialized snapshots reproducible when a consumer rebuilds a baseline.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Static noise filter only** — `evaluateNoiseAdmission` applies deterministic length and regex heuristics rather than semantic deduplication or embedding similarity.
- **No provider included** — this package defines the seam and pure helpers only; compose `@deepseek-ai/dsh-memory-local` or a custom subclass to back `ctx.memory`.
