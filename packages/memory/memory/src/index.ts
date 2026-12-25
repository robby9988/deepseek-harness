/**
 * Abstract persistent memory service seam (`ctx.memory`), workspace-key
 * resolution, Markdown frontmatter codec, and Muse entropy governance rules.
 *
 * @module @deepseek-ai/dsh-memory
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  MemoryAdmissionResult,
  MemoryBaselineSnapshot,
  MemoryDashboardSnapshot,
  MemoryEntry,
  MemoryExtractedCandidate,
  MemoryGetOptions,
  MemoryId,
  MemoryListFilter,
  MemoryMaintenanceReport,
  MemoryResolvedWorkspace,
  MemorySearchHit,
  MemorySearchRequest,
  MemoryWriteInput,
} from './types.ts'

export { MemoryError, type MemoryErrorCode } from './error.ts'
export { resolveWorkspaceKey } from './workspace-key.ts'
export { serializeMemoryEntry, parseMemoryEntry, renderMemoryIndex, type RenderedMemoryIndex } from './codec.ts'
export {
  evaluateNoiseAdmission,
  classifyAutoAdmission,
  isEligibleForDecay,
  type NoiseAdmissionDecision,
  type NoiseAdmissionOptions,
} from './governance.ts'
export {
  MemoryId,
  MemoryWorkspaceKey,
  type MemoryAdmissionResult,
  type MemoryBaselineSnapshot,
  type MemoryBaselineSource,
  type MemoryDashboardCounts,
  type MemoryDashboardSnapshot,
  type MemoryEntry,
  type MemoryExtractedCandidate,
  type MemoryGetOptions,
  type MemoryKind,
  type MemoryListFilter,
  type MemoryMaintenanceReport,
  type MemoryOrigin,
  type MemoryResolvedWorkspace,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySearchRequest,
  type MemoryState,
  type MemoryWriteInput,
  type VerifiedPathDigest,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    memory: MemoryService
  }
}

/**
 * Abstract persistent memory service mounted at `ctx.memory`. Providers store
 * durable user and project memories, enforce Muse entropy rules, and generate
 * deterministic KV-cache-safe baseline snapshots.
 */
export abstract class MemoryService extends Service {
  /**
   * Register this memory provider on `ctx.memory`.
   * @param ctx - owning Cordis context.
   */
  constructor(ctx: Context) {
    super(ctx, 'memory')
  }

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
  abstract admitExtracted(
    cwd: string,
    candidates: readonly MemoryExtractedCandidate[],
    sourceSessionId?: SessionId,
    signal?: AbortSignal,
  ): Promise<MemoryAdmissionResult[]>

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
}

export default MemoryService
