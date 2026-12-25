---
description: "Host skill lifecycle service: audited installs into user, workspace, or session scope, retained rollback copies, visibility toggles, and live integrity checks, reached from a Client as the skillManager Remote namespace."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-manager

English | [中文](README.zh.md)

## Summary

Install a whole skill tree from a Client into the user home, one workspace, or the running session, and keep every later change reversible. Each install is audited before anything is written: a blocked tree is refused, and a risky tree must be re-sent with the audit digest its report names. Replacing a skill retains the previous tree as a snapshot that `rollback` restores. `list`, `listInventory`, `getGovernance`, `previewDiff`, `previewFile`, `auditInstalled`, `setPolicy`, `setExternalPolicy`, `auditExternal`, and `uninstall` cover the rest of the lifecycle, and every change emits `skill-manager/changed` so a UI can refetch.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [base bundle](../../bundle/base/README.md) mounts the service as the `skill-manager` row, and a Client reaches it through the `skillManager` Remote namespace that [`dsh-api-remotes`](../../api/remotes/README.md) mounts.

### When to choose it

Choose it when a product surface owns skill installation: a proposed tree arrives from a Client, must pass a security audit, and may need to be rolled back. Skills that are only discovered from directories belong to [`dsh-skill-filesystem`](../skill-filesystem/README.md), which registers on `ctx.skills` without writing anything; hashing, the lock codec, and the audit itself belong to [`dsh-skill-audit`](../skill-audit/README.md).

### Minimal configuration

```yaml
- id: skill-manager
  name: '@deepseek-ai/dsh-skill-manager'
```

| Config | Default | Meaning |
|---|---|---|
| `dshHome` | `DSH_HOME` or `~/.dsh` | Home that owns the user-scope skills and the default sidecar state. |
| `stateDir` | `<dshHome>/cache/skill-manager` | Directory of the durable `state.json`. |
| `maxSkillBytes` | `5242880` | Largest accepted skill tree in bytes. |
| `maxFiles` | `200` | Largest accepted file count of one tree. |
| `maxSnapshotsPerSkill` | `5` | Retained pre-replacement copies per skill. |
| `maxPreviewFileBytes` | `262144` | Largest text file rendered by previews and diffs. |
| `catalogTokenBudget` | `2000` | Target estimated token budget for active model-invocable `<available_skills>` entries. |
| `staleAfterDays` | `30` | Days without invocation before an auto-invocable skill is flagged as stale. |
| `overlapThreshold` | `0.45` | Jaccard similarity threshold for flagging routing description overlaps. |
| `maxTrackedSessions` | `500` | Maximum number of per-session `skillUsage` rollups persisted in `state.json`. |

### Remote methods

- `list({ workspacePath? })` returns every managed skill the caller may see, sorted by name, with its description, scope, path, visibility, lock entry, last audit, retained snapshots, and file paths; a skill whose directory or document cannot be read is skipped.
- `listInventory({ workspacePath? })` returns `{ managed, external }`, combining managed skills with unmanaged local and bundled skills discovered from `ctx.skills` plus disabled entries retained in `externalPolicies`.
- `getGovernance({ workspacePath? })` returns the catalog token budget, aggregated per-skill invocation statistics from the host-only `skillUsage` session projection merged with durable rollups, description overlaps, and actionable stale/overlap/shadow recommendations.
- `installSkill({ name, scope, workspacePath?, files, binaryFiles?, lock, acknowledgedAuditDigest?, modelInvocable? })` audits the proposal, writes it into its scope, updates the lock, and returns the entry, the audit report, and the snapshot a replacement created.
- `previewDiff({ name, scope, workspacePath?, files, binaryFiles? })` compares a proposal with the installed tree without writing anything.
- `previewFile({ name, scope, workspacePath?, path })` returns a bounded text view of one installed file.
- `auditInstalled({ name, scope, workspacePath? })` re-audits the installed tree and reports whether its digest still matches the lock entry.
- `auditExternal({ name, workspacePath? })` runs a read-only audit on an unmanaged local or bundled skill directory and caches its `lastAudit` summary in `externalPolicies`.
- `rollback({ name, scope, workspacePath?, snapshotId? })` restores a retained copy; an omitted `snapshotId` selects the newest.
- `setPolicy({ name, scope, workspacePath?, enabled, modelInvocable })` persists the visibility override and returns the entry as it reads afterwards.
- `setExternalPolicy({ name, workspacePath?, enabled, modelInvocable })` persists visibility and model-invocation overrides plus display metadata for an unmanaged local or bundled skill so disabled skills stay visible and toggleable.
- `uninstall({ name, scope, workspacePath? })` removes the skill, its retained copies, and its lock entry.

A failed call reports `skill-manager/invalid-request`, `skill-manager/not-found`, `skill-manager/limit-exceeded`, `skill-manager/audit-blocked`, `skill-manager/confirmation-required`, `skill-manager/snapshot-not-found`, or `skill-manager/operation-failed`, each with the details its [type declaration](src/types.ts) names.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

A user skill lives in `<dshHome>/skills/<name>` and a workspace skill in `<workspace>/.dsh/skills/<name>`; each scope root keeps a `skills-lock.json` version 2 file. A disk install takes that lock file's lock, copies a replaced tree into `<root>/snapshots/<name>/<id>` (pruning to `maxSnapshotsPerSkill`), writes the proposal into a staging directory, swaps it into place, then commits the lock and the sidecar state together. A session install writes nothing: it registers an in-memory provider on `ctx.skills` and keeps the files in a map.

The sidecar `state.json` records one entry per scope and name for managed skills (including optional `installedAt`), optional `externalPolicies` keyed by skill name for unmanaged local or bundled skills, and optional bounded `sessionUsage` rollups keyed by session id. When `sessionProjections` and `sessions` are mounted, the service optionally registers the host-only `skillUsage` projection unit (no wire view, keeping its handle private) and overwrites each session's rollup on `turn/end` and session disposal. The service registers one `skill-manager` policy on `ctx.skills`; a managed skill record matches first by name and path (or session provider), and otherwise `externalPolicies` applies by name. Every policy change invalidates the registry's policies and emits `skill-manager/changed`.

| File | What it holds |
|---|---|
| [`src/index.ts`](src/index.ts) | The service, its twelve Remote methods, optional `skillUsage` projection registration, and the install, rollback, external governance, and policy helpers. |
| [`src/governance.ts`](src/governance.ts) | Pure catalog token estimation, usage aggregation, session rollup pruning, overlap detection, and recommendation builders. |
| [`src/usage-projection.ts`](src/usage-projection.ts) | Host-only `skillUsage` Session Projection definition and strict Zod state schema. |
| [`src/tree.ts`](src/tree.ts) | Tree decoding with install bounds, staging and atomic swap, and snapshot copies. |
| [`src/state.ts`](src/state.ts) | The sidecar state schema, its atomic read and write, and the scope-and-name state key. |
| [`src/frontmatter.ts`](src/frontmatter.ts) | `SKILL.md` frontmatter parsing and the fields the registry entry uses. |
| [`src/types.ts`](src/types.ts) | The JSON-safe request, result, event, and error types of the Remote namespace. |

</details>

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `skill-manager` policy it registers on `ctx.skills`: a managed skill reaches the model's catalog and loader only while that policy admits it.

#### KV Cache effect

No direct prompt effect. The skill registry and `dsh-tool-skill` own the catalog message; this service only invalidates their policies after each committed change.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the service is a poor fit or needs special operational care. They are current package constraints, not a task backlog.

- **External skills stay read-only** — unmanaged local and bundled skills support `listInventory`, `setExternalPolicy`, and read-only `auditExternal`; install replacement, `rollback`, and `uninstall` apply only to managed skills installed through this service.
- **Session skills vanish with the process** — a session install registers an in-memory provider and never touches disk; after a restart the name is gone.
- **Retained copies are whole trees** — each snapshot is a full copy of the replaced directory, pruning keeps the newest `maxSnapshotsPerSkill`, and no snapshot can be exported or imported.
- **Scopes do not resolve conflicts** — the same name in user, workspace, and session scope is three independent records; which one the model sees is the registry's priority decision.
- **The change event carries no diff** — consumers refetch the entries they display.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
