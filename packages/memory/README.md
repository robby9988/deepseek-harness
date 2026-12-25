---
description: "The memory group map: KV-cache-safe native persistent memory, Muse entropy ledger governance, model tools, and the /memory slash command."
kind: "package-group"
---

# packages/memory

English | [中文](README.zh.md)

## Summary

The memory group provides native persistent user and project memory across sessions without invalidating the KV Cache prefix mid-conversation. It defines the `ctx.memory` service seam (`memory`), ships a local Markdown and `StorageDomain` Muse entropy ledger provider (`memory-local`), mounts KV-cache-safe baseline injection, dual-track auto-extraction, and four model tools (`tool-memory`), and exposes the human `/memory` slash command (`command-memory`).

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`memory`](memory/README.md) | Abstract `ctx.memory` service seam, Git worktree workspace-key resolver, Markdown frontmatter codec, and pure Muse governance rules | defines `ctx.memory` |
| [`memory-local`](memory-local/README.md) | Local Markdown file store with `StorageDomain` `memory_ledger` drift detection, disk reconciliation, and zero-hit decay | provides `ctx.memory` |
| [`tool-memory`](tool-memory/README.md) | Once-per-session and post-compaction baseline injection, dual-track background extractor, and `memory_search` / `memory_read` / `memory_write` / `memory_delete` | registers on `ctx.tools`, `ctx.systemPrompt`, `ctx.sessionProjections` |
| [`command-memory`](command-memory/README.md) | Human-facing `/memory` slash command for dashboard, listing, hit-neutral inspection, pinning, promotion, archiving, deletion, and maintenance | registers on `ctx.commands` |

-----

<a id="related-documentation"></a>
## Related documentation

- [Persistent memory subsystem reference](../../docs/subsystems/memory.md) — `ctx.memory` service API, `MemoryEntry` fields, and `MemoryBaselineSource`.
- [Memory service seam](memory/README.md) — shared branded types, `MemoryBaselineSource`, and pure codec/governance helpers.
- [Local memory provider](memory-local/README.md) — directory layout, Muse ledger schema, and configuration bounds.
- [Model memory tools](tool-memory/README.md) — KV-cache-safe baseline lifecycle and dual-track extraction triggers.
- [Human `/memory` command](command-memory/README.md) — slash-command subcommands and hit-neutral inspection.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
