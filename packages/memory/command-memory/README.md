---
description: "Human-facing /memory slash command for inspecting, pinning, promoting, archiving, deleting, and auditing persistent memories."
kind: "package-reference"
---

# @deepseek-ai/dsh-command-memory

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-command-memory` registers the `/memory` slash command on `ctx.commands` so humans can view workspace memory dashboards, filter entries by state, inspect full entries without inflating `hitCount`, pin or unpin important records, promote candidates, archive or delete stale records, and trigger Muse maintenance audits directly without calling the model.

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

Mount this plugin after `commands`, `memory`, and `workingDirectory`. No plugin configuration is required.

### Subcommands

- `/memory` or `/memory status` — display workspace key, counts per state, baseline bytes, and top active/candidate entries.
- `/memory list [active|candidate|stale|archived|all]` — list visible memories filtered by lifecycle state.
- `/memory show <id>` — show full metadata and body with `recordHit: false` so human inspection never inflates `hitCount`.
- `/memory pin <id>` / `/memory unpin <id>` — toggle pinning in `MEMORY.md` and decay exemption.
- `/memory promote <id>` — promote a `candidate`, `stale`, or `archived` entry back to `active`.
- `/memory archive <id>` / `/memory delete <id>` — archive or permanently delete an entry.
- `/memory maintain` — run disk reconciliation, verified-path drift checks, and zero-hit decay.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Loader entry (`name`, `inject`, `apply`) registering the `/memory` command handler |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Memory group map](../README.md) — overview of all four packages in `packages/memory`.
- [Local memory provider](../memory-local/README.md) — storage engine behind `/memory`.
- [Model memory tools](../tool-memory/README.md) — model-facing counterpart over `ctx.memory`.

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

### Human slash command execution

#### What the model sees

The `/memory` command runs strictly inside `ctx.commands` and returns command text directly to the human UI without emitting model-facing user, assistant, or tool messages; only its indirect state updates via `ctx.memory` (such as `pin`, `promote`, `archive`, or `delete`) affect future snapshots rendered on `buildBaseline`.

#### Token effect

Zero direct tokens per `/memory` invocation because command output never enters model requests.

#### KV Cache effect

Prefix-neutral for active sessions because `/memory` neither modifies conversation messages nor triggers baseline re-injection mid-session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Plain-text output only** — command responses return concise Markdown/plain text lines rather than a structured client card or interactive browser panel.
- **Single-argument ids** — mutating subcommands operate on one memory id per invocation without batch filters or interactive confirmation prompts.
