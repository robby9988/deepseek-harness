---
description: "Local Markdown persistent memory provider backed by a StorageDomain Muse entropy ledger (memory_ledger)."
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-local

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-memory-local` implements `ctx.memory` using human-editable Markdown files with YAML frontmatter under `<root>/user/` and `<root>/projects/<workspaceKey>/`, paired with a `StorageDomain` table (`memory_ledger.entries`) that tracks Muse entropy metadata, hit counts, verified-path drift, disk reconciliation, and zero-hit archival decay.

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

Mount this plugin after `storageDomain` to persist memories on local disk while keeping Git worktrees unified under shared project directories.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `root` | `<DSH_HOME>/memory` | Root directory storing `user/` and `projects/<workspaceKey>/` Markdown trees |
| `maxIndexBytes` | `4096` | Strict UTF-8 byte cap per scope `MEMORY.md` index (integer `>= 256`) |
| `archiveAfterDays` | `30` | Days before zero-hit unpinned active entries decay to `archived` (integer `>= 1`) |
| `maxEntriesPerScope` | `200` | Maximum non-archived entries permitted per scope bucket (integer `>= 10`) |

### Storage layout

User memories live in `<root>/user/MEMORY.md` and `<root>/user/entries/<id>.md`. Project memories live in `<root>/projects/<workspaceKey>/MEMORY.md` and `<root>/projects/<workspaceKey>/entries/<id>.md`. Every mutation writes the entry file atomically, updates `memory_ledger`, and regenerates that scope's `MEMORY.md`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/ledger.ts`](src/ledger.ts) | Zod v4 record schema and `memory_ledger` `StorageDomain` specification |
| [`src/files.ts`](src/files.ts) | Safe id validation, atomic temp-and-rename writes, SHA-256 path fingerprinting, and `</system-reminder>` escaping |
| [`src/index.ts`](src/index.ts) | `LocalMemoryService` plugin class with FIFO write serialization and Muse maintenance |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Memory service seam](../memory/README.md) — interface contract, workspace-key rules, and codec helpers.
- [Model memory tools](../tool-memory/README.md) — injects baseline snapshots produced by `buildBaseline`.
- [Human `/memory` command](../command-memory/README.md) — inspects entries without incrementing `hitCount`.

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

### Baseline snapshot output

#### What the model sees

`LocalMemoryService` registers no tools or prompt sections directly. When consumers call `buildBaseline(cwd)`, it returns concatenated `User Memory` and `Project Memory (<workspaceKey>)` Markdown sections with literal `</system-reminder>` closing tags escaped as `<\/system-reminder>` so stored memory content cannot escape its wrapper tag.

#### Token effect

Each scope index returned by `buildBaseline` is bounded strictly to `maxIndexBytes` UTF-8 bytes, capping the combined snapshot at roughly twice `maxIndexBytes` plus a separating blank line.

#### KV Cache effect

This provider updates `MEMORY.md` on disk during writes, hits, and maintenance, without pushing changes into active model requests; callers own when a snapshot enters conversation history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single-process write serialization** — the internal FIFO queue serializes mutations within one `LocalMemoryService` instance; concurrent processes sharing the same `<root>` are not coordinated by file locks.
- **Large-file fingerprinting cap** — files larger than 16 MiB record existence and byte size without reading bytes for a SHA-256 digest.
- **Best-effort disk reconciliation** — unreadable or corrupted Markdown files on disk are warned and skipped during `maintain()` rather than aborting the audit.
