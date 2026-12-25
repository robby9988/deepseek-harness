/**
 * Shared types, branded identifiers, and message-source augmentation for persistent memory.
 *
 * @module @deepseek-ai/dsh-memory/types
 */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Opaque identifier for a single persisted memory entry. */
export type MemoryId = Branded<'MemoryId'>

/**
 * Brand a string as a {@link MemoryId}.
 * @param id - raw entry identifier string.
 * @returns the same string with the {@link MemoryId} brand.
 */
export function MemoryId(id: string): MemoryId {
  return brandString<MemoryId>(id)
}

/** Canonical identifier grouping a repository and all of its linked Git worktrees. */
export type MemoryWorkspaceKey = Branded<'MemoryWorkspaceKey'>

/**
 * Brand a string as a {@link MemoryWorkspaceKey}.
 * @param key - canonical workspace-key string.
 * @returns the same string with the {@link MemoryWorkspaceKey} brand.
 */
export function MemoryWorkspaceKey(key: string): MemoryWorkspaceKey {
  return brandString<MemoryWorkspaceKey>(key)
}

/** Visibility scope of a memory entry. */
export type MemoryScope = 'user' | 'project'

/** Semantic category controlling index priority and auto-admission policy. */
export type MemoryKind = 'user' | 'feedback' | 'project' | 'reference'

/** Lifecycle state in the Muse entropy governance flow. */
export type MemoryState = 'active' | 'candidate' | 'stale' | 'archived'

/** Origin channel describing how a memory entry entered the store. */
export type MemoryOrigin = 'explicit' | 'auto-high' | 'auto-low' | 'user'

/** Content fingerprint recorded for a file path referenced by a memory entry. */
export interface VerifiedPathDigest {
  /** Normalized absolute path or project-root-relative path. */
  readonly path: string
  /** Whether the path existed when fingerprinted. */
  readonly exists: boolean
  /** Regular-file byte size when the path existed as a file. */
  readonly size?: number
  /** Hex SHA-256 content hash when the path existed as a regular file. */
  readonly sha256?: string
}

/** Complete durable record for one persistent memory entry. */
export interface MemoryEntry {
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

/** Result returned by {@link resolveWorkspaceKey}. */
export interface MemoryResolvedWorkspace {
  /** Canonical key shared by a repository and all of its Git worktrees. */
  readonly workspaceKey: MemoryWorkspaceKey
  /** Resolved project root directory (or canonicalized `cwd` outside Git). */
  readonly projectRoot: string
  /** Shared main `.git` directory when `cwd` lies inside a Git repository. */
  readonly sharedGitDir?: string
}

/** Caller input for creating or updating a memory entry. */
export interface MemoryWriteInput {
  /** Existing or requested entry id; when omitted, deduplicates by scope/workspace/title. */
  readonly id?: MemoryId
  /** Target visibility scope. */
  readonly scope: MemoryScope
  /** Explicit workspace key for project-scoped writes. */
  readonly workspaceKey?: MemoryWorkspaceKey
  /** Working directory used to resolve `workspaceKey` and relative `verifiedPaths`. */
  readonly cwd?: string
  /** Semantic category. */
  readonly kind: MemoryKind
  /** Explicit initial state; defaults to `'active'`. */
  readonly state?: MemoryState
  /** Explicit creation channel; defaults to `'explicit'`. */
  readonly origin?: MemoryOrigin
  /** Concise entry title. */
  readonly title: string
  /** One-line index summary. */
  readonly summary: string
  /** Full Markdown body. */
  readonly content: string
  /** Whether to pin the entry at the top of `MEMORY.md` and exempt it from decay. */
  readonly pinned?: boolean
  /** Session identifier to record as the writer. */
  readonly sourceSessionId?: SessionId
  /** File paths to fingerprint and verify during maintenance. */
  readonly verifiedPaths?: readonly string[]
}

/** Filter and scoring request for searching memories. */
export interface MemorySearchRequest {
  /** Search terms matched case-insensitively across title, summary, content, and kind. */
  readonly query: string
  /** Working directory used to resolve the active project workspace key. */
  readonly cwd?: string
  /** Explicit project workspace key filter. */
  readonly workspaceKey?: MemoryWorkspaceKey
  /** Optional scope restriction. */
  readonly scope?: MemoryScope
  /** Optional kind restriction. */
  readonly kind?: MemoryKind
  /** Whether to include `archived` entries (defaults to `false`). */
  readonly includeArchived?: boolean
  /** Whether to include `candidate` entries (defaults to `false`). */
  readonly includeCandidates?: boolean
  /** Whether to include `stale` entries (defaults to `true`). */
  readonly includeStale?: boolean
  /** Maximum number of hits to return. */
  readonly limit?: number
  /** Whether to increment `hitCount` and update `lastHitAt` on returned entries (defaults to `true`). */
  readonly recordHit?: boolean
}

/** Ranked search hit paired with its relevance score. */
export interface MemorySearchHit {
  /** Matched memory entry (reflecting incremented hit metadata when recorded). */
  readonly entry: MemoryEntry
  /** Deterministic positive relevance score. */
  readonly score: number
}

/** Options controlling single-entry reads. */
export interface MemoryGetOptions {
  /** Whether to increment `hitCount` and update `lastHitAt` (defaults to `true`). */
  readonly recordHit?: boolean
}

/** Filter options for listing memories without mutating hit counts. */
export interface MemoryListFilter {
  /** Working directory used to resolve the active project workspace key. */
  readonly cwd?: string
  /** Explicit workspace key for project entries. */
  readonly workspaceKey?: MemoryWorkspaceKey
  /** Optional scope filter. */
  readonly scope?: MemoryScope
  /** Optional kind filter. */
  readonly kind?: MemoryKind
  /** Optional lifecycle state filter (`'all'` includes every state). */
  readonly state?: MemoryState | 'all'
}

/** Outcome of one Muse maintenance pass across disk reconciliation, drift, and decay. */
export interface MemoryMaintenanceReport {
  /** Canonical workspace key audited. */
  readonly workspaceKey: MemoryWorkspaceKey
  /** Number of entries examined during drift and decay checks. */
  readonly checkedCount: number
  /** Active entries transitioned to `stale` due to missing or modified verified paths. */
  readonly markedStale: readonly MemoryId[]
  /** Zero-hit unpinned active entries transitioned to `archived` by decay. */
  readonly archivedByDecay: readonly MemoryId[]
  /** Entries updated in or imported into the ledger from external Markdown edits. */
  readonly reconciledFromDisk: readonly MemoryId[]
}

/** Frozen `MEMORY.md` baseline snapshot injected once per session or compaction cycle. */
export interface MemoryBaselineSnapshot {
  /** Canonical workspace key for the included project index. */
  readonly workspaceKey: MemoryWorkspaceKey
  /** Combined rendered Markdown index text (empty when no entries are eligible). */
  readonly text: string
  /** Short SHA-256 digest identifying the exact rendered baseline text. */
  readonly digest: string
  /** Ids of user-scoped entries included in the rendered baseline. */
  readonly userEntryIds: readonly MemoryId[]
  /** Ids of project-scoped entries included in the rendered baseline. */
  readonly projectEntryIds: readonly MemoryId[]
  /** UTF-8 byte length of {@link text}. */
  readonly totalBytes: number
}

/** Candidate memory emitted by automatic session extraction. */
export interface MemoryExtractedCandidate {
  /** Target visibility scope. */
  readonly scope: MemoryScope
  /** Semantic category. */
  readonly kind: MemoryKind
  /** Concise title. */
  readonly title: string
  /** One-line summary. */
  readonly summary: string
  /** Full Markdown body. */
  readonly content: string
  /** Extraction confidence controlling direct admission versus candidate quarantine. */
  readonly confidence: 'high' | 'low'
  /** Optional file paths referenced by the candidate. */
  readonly verifiedPaths?: readonly string[]
}

/** Result of evaluating one extracted candidate through noise and dual-track admission. */
export interface MemoryAdmissionResult {
  /** Disposition assigned to the candidate. */
  readonly status: 'admitted' | 'updated' | 'rejected'
  /** Resulting entry when admitted or updated. */
  readonly entry?: MemoryEntry
  /** Explanation when rejected. */
  readonly reason?: string
}

/** Per-state entry counts reported in the dashboard snapshot. */
export interface MemoryDashboardCounts {
  readonly active: number
  readonly candidate: number
  readonly stale: number
  readonly archived: number
}

/** Human-oriented dashboard summary for the current workspace and user store. */
export interface MemoryDashboardSnapshot {
  /** Canonical workspace key. */
  readonly workspaceKey: MemoryWorkspaceKey
  /** Resolved project root directory. */
  readonly projectRoot: string
  /** Counts per lifecycle state across visible user and project entries. */
  readonly counts: MemoryDashboardCounts
  /** UTF-8 byte length of the current baseline index. */
  readonly baselineBytes: number
  /** Visible entries sorted deterministically for display. */
  readonly entries: readonly MemoryEntry[]
}

/** Message source stamped on durable KV-cache-safe baseline memory reminders. */
export interface MemoryBaselineSource {
  readonly kind: 'memory-baseline'
  readonly form: 'instructions'
  readonly baseline: true
  readonly workspaceKey: MemoryWorkspaceKey
  readonly digest: string
  readonly entryCount: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memory-baseline': MemoryBaselineSource
  }
}
