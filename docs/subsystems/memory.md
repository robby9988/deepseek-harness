# Persistent Memory

English | [中文](memory.zh.md)

The persistent memory capability seam stores durable cross-session user and project facts without invalidating the KV Cache prefix mid-conversation. Its Service Definition is [dsh-memory](../../packages/memory/memory/README.md) (`ctx.memory`), its local Service Provider is [dsh-memory-local](../../packages/memory/memory-local/README.md), and its Consumers are [dsh-tool-memory](../../packages/memory/tool-memory/README.md) and [dsh-command-memory](../../packages/memory/command-memory/README.md).

Source: [`packages/memory/memory/src/types.ts`](../../packages/memory/memory/src/types.ts)

## Identity and lifecycle

`MemoryId` and `MemoryWorkspaceKey` are [branded ids](core.md#branded-ids). Project memories are keyed by canonical Git shared-dir identity so linked worktrees share one project store.

```ts type-equiv
/** Opaque identifier for a single persisted memory entry. */
type MemoryId = Branded<'MemoryId'>
```

```ts type-equiv
/** Canonical identifier grouping a repository and all of its linked Git worktrees. */
type MemoryWorkspaceKey = Branded<'MemoryWorkspaceKey'>
```

```ts type-equiv
/** Complete durable record for one persistent memory entry. */
interface MemoryEntry {
  /** Stable unique identifier across Markdown files and the ledger. */
  readonly id: MemoryId
  /** User-global or workspace-scoped visibility. */
  readonly scope: MemoryScope
  /** Canonical workspace key; present when `scope === 'project'`. */
  readonly workspaceKey?: MemoryWorkspaceKey
  /** Semantic category governing ranking and admission. */
  readonly kind: MemoryKind
  /** Current lifecycle state. */
  readonly state: MemoryState
  /** Channel through which the entry was created or admitted. */
  readonly origin: MemoryOrigin
  /** Concise single-line entry title. */
  readonly title: string
  /** One-line summary rendered in the hot `MEMORY.md` index. */
  readonly summary: string
  /** Full Markdown body retrieved via `memory_read` or `/memory show`. */
  readonly content: string
  /** Whether this entry is exempt from zero-hit decay and prioritized in `MEMORY.md`. */
  readonly pinned: boolean
  /** Number of model-attributed reads or search hits. */
  readonly hitCount: number
  /** Unix epoch milliseconds of the most recent recorded hit. */
  readonly lastHitAt?: number
  /** Unix epoch milliseconds when the entry was first created. */
  readonly createdAt: number
  /** Unix epoch milliseconds when the entry was last updated. */
  readonly updatedAt: number
  /** Originating session identifier when written or extracted from a session. */
  readonly sourceSessionId?: SessionId
  /** File fingerprints monitored by Muse drift detection. */
  readonly verifiedPaths: readonly VerifiedPathDigest[]
  /** Explanation recorded when drift detection marks the entry `stale`. */
  readonly staleReason?: string
}
```

## Baseline and governance

Frozen `MEMORY.md` baselines are injected once at session start and once after each `compaction/summary` using `MemoryBaselineSource` on a `user/message` event. Mechanical Muse governance checks verified-path drift and zero-hit decay through `maintain()` without requiring LLM inference.

```ts type-equiv
/** Message source stamped on durable KV-cache-safe baseline memory reminders. */
interface MemoryBaselineSource {
  readonly kind: 'memory-baseline'
  readonly form: 'instructions'
  readonly baseline: true
  readonly workspaceKey: MemoryWorkspaceKey
  readonly digest: string
  readonly entryCount: number
}
```

## Service behavior

[`MemoryService`](../../packages/memory/memory/src/index.ts) defines workspace resolution, baseline building, ranked search, single-entry reads, validated writes, dual-track extracted candidate admission, lifecycle transitions (`setPinned`, `promote`, `archive`, `delete`), hit-neutral listing, mechanical maintenance, and dashboard snapshots.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxmemory--memoryservice-abstract-seam"></a>

### `ctx.memory` — `MemoryService` (abstract seam)

Abstract persistent memory service mounted at `ctx.memory`. Providers store durable user and project memories, enforce Muse entropy rules, and generate deterministic KV-cache-safe baseline snapshots.

```ts cordis-catalog
/**
 * Resolve the canonical workspace key and project root for `cwd`.
 * @param cwd - working directory inside or outside a Git repository.
 * @param signal - optional cancellation signal.
 * @returns canonical workspace identity shared across linked Git worktrees.
 */
abstract resolveWorkspace(cwd: string, signal?: AbortSignal): Promise<MemoryResolvedWorkspace>

/**
 * Run maintenance and build a frozen `MEMORY.md` baseline snapshot for `cwd`.
 * @param cwd - active session working directory.
 * @param signal - optional cancellation signal.
 * @returns combined baseline index text, digest, included ids, and UTF-8 byte length.
 */
abstract buildBaseline(cwd: string, signal?: AbortSignal): Promise<MemoryBaselineSnapshot>

/**
 * Search memories matching the supplied query and filters.
 * @param request - query string, scope/state filters, and hit-recording preference.
 * @param signal - optional cancellation signal.
 * @returns ranked search hits.
 */
abstract search(request: MemorySearchRequest, signal?: AbortSignal): Promise<MemorySearchHit[]>

/**
 * Fetch a single memory entry by id.
 * @param id - target memory identifier.
 * @param options - optional hit-recording control (`recordHit` defaults to `true`).
 * @param signal - optional cancellation signal.
 * @returns the entry, or `undefined` when absent.
 */
abstract get(id: MemoryId, options?: MemoryGetOptions, signal?: AbortSignal): Promise<MemoryEntry | undefined>

/**
 * Create or update a memory entry after noise validation and path fingerprinting.
 * @param input - entry payload and scope metadata.
 * @param signal - optional cancellation signal.
 * @returns the persisted memory entry.
 */
abstract write(input: MemoryWriteInput, signal?: AbortSignal): Promise<MemoryEntry>

/**
 * Filter and admit auto-extracted memory candidates through the dual-track policy.
 * @param cwd - active session working directory.
 * @param candidates - extracted candidates to evaluate.
 * @param sourceSessionId - optional originating session id.
 * @param signal - optional cancellation signal.
 * @returns one disposition per input candidate in order.
 */
abstract admitExtracted( cwd: string, candidates: readonly MemoryExtractedCandidate[], sourceSessionId?: SessionId, signal?: AbortSignal, ): Promise<MemoryAdmissionResult[]>

/**
 * Pin or unpin an existing entry.
 * @param id - target memory identifier.
 * @param pinned - desired pinned state.
 * @param signal - optional cancellation signal.
 * @returns the updated entry.
 */
abstract setPinned(id: MemoryId, pinned: boolean, signal?: AbortSignal): Promise<MemoryEntry>

/**
 * Promote a `candidate`, `stale`, or `archived` entry back to `active`.
 * @param id - target memory identifier.
 * @param signal - optional cancellation signal.
 * @returns the updated entry.
 */
abstract promote(id: MemoryId, signal?: AbortSignal): Promise<MemoryEntry>

/**
 * Transition an entry to `archived`.
 * @param id - target memory identifier.
 * @param signal - optional cancellation signal.
 * @returns the updated entry.
 */
abstract archive(id: MemoryId, signal?: AbortSignal): Promise<MemoryEntry>

/**
 * Permanently delete an entry from storage and regenerate its scope index.
 * @param id - target memory identifier.
 * @param signal - optional cancellation signal.
 * @returns `true` if the entry existed and was deleted, `false` otherwise.
 */
abstract delete(id: MemoryId, signal?: AbortSignal): Promise<boolean>

/**
 * List memories matching the supplied filter without incrementing hit counts.
 * @param filter - optional scope, workspace, kind, and state filters.
 * @param signal - optional cancellation signal.
 * @returns matching entries in deterministic order.
 */
abstract list(filter?: MemoryListFilter, signal?: AbortSignal): Promise<MemoryEntry[]>

/**
 * Reconcile disk edits, detect verified-path drift, decay zero-hit entries, and rewrite `MEMORY.md`.
 * @param cwd - active workspace directory.
 * @param signal - optional cancellation signal.
 * @returns summary of reconciled, stale, and archived entries.
 */
abstract maintain(cwd: string, signal?: AbortSignal): Promise<MemoryMaintenanceReport>

/**
 * Compute a human-readable dashboard snapshot for the user store and active workspace.
 * @param cwd - active workspace directory.
 * @param signal - optional cancellation signal.
 * @returns state counts, baseline byte size, and visible entries.
 */
abstract dashboard(cwd: string, signal?: AbortSignal): Promise<MemoryDashboardSnapshot>
```

Types: [SessionId](core.md)

Source: [`packages/memory/memory/src/index.ts`](../../packages/memory/memory/src/index.ts)
<!-- END GENERATED cordis-surface -->
