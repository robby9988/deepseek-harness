/**
 * Local Markdown persistent memory provider backed by a `StorageDomain` Muse
 * entropy ledger (`memory_ledger`).
 *
 * @module @deepseek-ai/dsh-memory-local
 */

import { createHash, randomUUID } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  classifyAutoAdmission,
  evaluateNoiseAdmission,
  isEligibleForDecay,
  MemoryError,
  MemoryId,
  MemoryService,
  parseMemoryEntry,
  renderMemoryIndex,
  resolveWorkspaceKey,
  serializeMemoryEntry,
  type MemoryAdmissionResult,
  type MemoryBaselineSnapshot,
  type MemoryDashboardCounts,
  type MemoryDashboardSnapshot,
  type MemoryEntry,
  type MemoryExtractedCandidate,
  type MemoryGetOptions,
  type MemoryKind,
  type MemoryListFilter,
  type MemoryMaintenanceReport,
  type MemoryResolvedWorkspace,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySearchRequest,
  type MemoryWorkspaceKey,
  type MemoryWriteInput,
  type VerifiedPathDigest,
} from '@deepseek-ai/dsh-memory'
import {
  assertSafeEntryId,
  atomicWriteText,
  escapeSystemReminder,
  fingerprintPath,
  listEntryMarkdownFiles,
  readUtf8File,
  removeIfExists,
  resolveScopeLayout,
} from './files.ts'
import { memoryLedgerDomainSpec } from './ledger.ts'

const DEFAULT_MAX_INDEX_BYTES = 4096
const DEFAULT_ARCHIVE_AFTER_DAYS = 30
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 200
const DEFAULT_SEARCH_LIMIT = 10

/** Plugin configuration for {@link LocalMemoryService}. */
export interface Config {
  /** Root directory storing `user/` and `projects/<workspaceKey>/` Markdown trees. */
  root?: string
  /** Strict UTF-8 byte budget per scope `MEMORY.md` index (integer >= 256). */
  maxIndexBytes?: number
  /** Inactivity window in days before zero-hit unpinned active entries archive (integer >= 1). */
  archiveAfterDays?: number
  /** Maximum non-archived entries permitted per scope bucket (integer >= 10). */
  maxEntriesPerScope?: number
}

/** Validate a positive integer config field with an explicit minimum bound. */
function assertIntMin(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new MemoryError(
      `memory-local: ${name} must be a safe integer >= ${String(min)}, got ${String(value)}`,
      'MEMORY_INVALID_CONFIG',
    )
  }
  return value
}

/** Score one entry against whitespace-split lowercase search terms. */
function scoreEntry(entry: MemoryEntry, terms: readonly string[]): number {
  if (terms.length === 0) return entry.pinned ? 1.5 : 1
  const title = entry.title.toLowerCase()
  const summary = entry.summary.toLowerCase()
  const content = entry.content.toLowerCase()
  const kind = entry.kind.toLowerCase()
  let score = 0
  for (const term of terms) {
    if (title.includes(term)) score += 4
    if (summary.includes(term)) score += 2
    if (content.includes(term)) score += 1
    if (kind.includes(term)) score += 1
  }
  if (score === 0) return 0
  return score + (entry.pinned ? 0.5 : 0)
}

/** Compare entries deterministically for dashboard and list displays. */
function compareDisplayOrder(left: MemoryEntry, right: MemoryEntry): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
  if (left.hitCount !== right.hitCount) return right.hitCount - left.hitCount
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.id < right.id ? -1 : 1
}

/** Strip undefined optional properties so stored records stay lossless JSON. */
function compactEntry(entry: MemoryEntry): MemoryEntry {
  return {
    id: entry.id,
    scope: entry.scope,
    ...(entry.workspaceKey === undefined ? {} : { workspaceKey: entry.workspaceKey }),
    kind: entry.kind,
    state: entry.state,
    origin: entry.origin,
    title: entry.title,
    summary: entry.summary,
    content: entry.content,
    pinned: entry.pinned,
    hitCount: entry.hitCount,
    ...(entry.lastHitAt === undefined ? {} : { lastHitAt: entry.lastHitAt }),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.sourceSessionId === undefined ? {} : { sourceSessionId: entry.sourceSessionId }),
    verifiedPaths: entry.verifiedPaths,
    ...(entry.staleReason === undefined ? {} : { staleReason: entry.staleReason }),
  }
}

/**
 * Local filesystem + `StorageDomain` provider implementing `ctx.memory`.
 * Markdown files under `<root>/user/` and `<root>/projects/<workspaceKey>/`
 * remain human-editable; the `memory_ledger` domain tracks Muse entropy state.
 */
export class LocalMemoryService extends MemoryService {
  static inject = ['storageDomain']

  static Config: Schema<Config> = Schema.object({
    root: Schema.string().description('Root directory for persisted Markdown memory files.'),
    maxIndexBytes: Schema.number().default(DEFAULT_MAX_INDEX_BYTES).description('Strict UTF-8 byte cap for each MEMORY.md index.'),
    archiveAfterDays: Schema.number().default(DEFAULT_ARCHIVE_AFTER_DAYS).description('Days before zero-hit unpinned entries archive.'),
    maxEntriesPerScope: Schema.number().default(DEFAULT_MAX_ENTRIES_PER_SCOPE).description('Maximum non-archived entries per scope.'),
  })

  private readonly root: string
  private readonly maxIndexBytes: number
  private readonly archiveAfterDays: number
  private readonly maxEntriesPerScope: number
  private domain!: Domain<typeof memoryLedgerDomainSpec>
  private table!: KvTable<MemoryId, MemoryEntry>
  private queue: Promise<void> = Promise.resolve()
  private disposed = false
  private mutationVersion = 0
  private readonly mutationListeners = new Set<() => void>()

  /**
   * Current monotonic mutation counter bumped on every committed memory change.
   * Used by callers to avoid rescanning disk/git when nothing has changed.
   */
  get version(): number {
    return this.mutationVersion
  }

  /**
   * Subscribe to committed mutation notifications (write/archive/delete/promote/setPinned/reconcile).
   * @param listener - callback invoked when memory state mutates.
   * @returns disposer removing the listener.
   */
  onDidMutate(listener: () => void): () => void {
    this.mutationListeners.add(listener)
    return () => {
      this.mutationListeners.delete(listener)
    }
  }

  private bumpVersion(): void {
    this.mutationVersion += 1
    for (const listener of this.mutationListeners) {
      listener()
    }
  }

  /**
   * Construct and validate the local memory provider.
   * @param ctx - owning Cordis context with `storageDomain` injected.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this.root = resolve(config.root ?? join(resolveDshHome(), 'memory'))
    this.maxIndexBytes = assertIntMin('maxIndexBytes', config.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES, 256)
    this.archiveAfterDays = assertIntMin('archiveAfterDays', config.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS, 1)
    this.maxEntriesPerScope = assertIntMin('maxEntriesPerScope', config.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES_PER_SCOPE, 10)
  }

  /** Open the `memory_ledger` domain and tie its drain/close lifecycle to this fiber. */
  protected async [Service.init](): Promise<void> {
    this.domain = await this.ctx.storageDomain.open(memoryLedgerDomainSpec)
    this.table = this.domain.table('entries')
    this.ctx.effect(() => async () => {
      this.disposed = true
      await this.queue
      await this.domain.close()
    }, 'memory-local.domain')
  }

  /** Serialize mutating ledger and Markdown operations on one FIFO promise chain. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new MemoryError('memory-local service has been disposed', 'MEMORY_STORAGE_ERROR'))
    }
    const run = this.queue.then(() => {
      /* v8 ignore next -- guards tasks queued just before dispose finishes */
      if (this.disposed) {
        throw new MemoryError('memory-local service has been disposed', 'MEMORY_STORAGE_ERROR')
      }
      return task()
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Read the optional `ctx.fs` service dynamically when composed. */
  private optionalFs(): FileSystem | undefined {
    return this.ctx.get('fs')
  }

  /** Return all entries currently stored in the ledger. */
  private allEntries(): MemoryEntry[] {
    return [...this.table.entries()].map(([, entry]) => entry)
  }

  /** Filter entries belonging to one scope bucket (`user` or a specific project workspace). */
  private bucketEntries(scope: MemoryScope, workspaceKey: MemoryWorkspaceKey | undefined): MemoryEntry[] {
    return this.allEntries().filter(entry =>
      entry.scope === scope && (scope === 'user' || entry.workspaceKey === workspaceKey),
    )
  }

  /** Rewrite one scope's `MEMORY.md` file deterministically from ledger state. */
  private async rewriteIndex(scope: MemoryScope, workspaceKey: MemoryWorkspaceKey | undefined): Promise<void> {
    const layout = resolveScopeLayout(this.root, scope, workspaceKey)
    const headerTitle = scope === 'user' ? 'User Memory' : `Project Memory (${String(workspaceKey)})`
    const rendered = renderMemoryIndex(this.bucketEntries(scope, workspaceKey), this.maxIndexBytes, headerTitle)
    if (rendered.text.length === 0) {
      await removeIfExists(layout.indexPath)
      return
    }
    await atomicWriteText(layout.indexPath, rendered.text)
  }

  /** Persist an entry to both its Markdown file and the ledger table. */
  private async persistEntry(entry: MemoryEntry): Promise<MemoryEntry> {
    const normalized = compactEntry(entry)
    const layout = resolveScopeLayout(this.root, normalized.scope, normalized.workspaceKey)
    await atomicWriteText(layout.entryPath(normalized.id), serializeMemoryEntry(normalized))
    await this.table.put(normalized.id, normalized)
    return normalized
  }

  /** Fingerprint a list of verified paths against the resolved project root. */
  private async fingerprintAll(
    paths: readonly string[] | undefined,
    projectRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<VerifiedPathDigest[]> {
    if (paths === undefined || paths.length === 0) return []
    const fs = this.optionalFs()
    const unique = [...new Set(paths.map(p => p.trim()).filter(p => p.length > 0))]
    const results: VerifiedPathDigest[] = []
    for (const rawPath of unique) {
      signal?.throwIfAborted()
      results.push(await fingerprintPath(rawPath, projectRoot, fs, signal))
    }
    return results
  }

  /** Resolve a target workspace key from explicit `workspaceKey` or `cwd`. */
  private async resolveOptionalWorkspace(
    cwd: string | undefined,
    workspaceKey: MemoryWorkspaceKey | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ workspaceKey?: MemoryWorkspaceKey; projectRoot: string }> {
    if (workspaceKey !== undefined) {
      return { workspaceKey, projectRoot: cwd === undefined ? process.cwd() : resolve(cwd) }
    }
    if (cwd === undefined) return { projectRoot: process.cwd() }
    const resolved = await this.resolveWorkspace(cwd, signal)
    return { workspaceKey: resolved.workspaceKey, projectRoot: resolved.projectRoot }
  }

  /** Locate an existing entry by exact id, throwing `MEMORY_NOT_FOUND` when missing. */
  private requireEntry(id: MemoryId): MemoryEntry {
    const entry = this.table.get(id)
    if (entry === undefined) {
      throw new MemoryError(`memory entry not found: ${id}`, 'MEMORY_NOT_FOUND')
    }
    return entry
  }

  /** Apply the core write logic while already holding the serialization queue. */
  private async writeUnlocked(input: MemoryWriteInput, signal: AbortSignal | undefined): Promise<MemoryEntry> {
    signal?.throwIfAborted()
    const verdict = evaluateNoiseAdmission(input, { strictNoisePatterns: input.origin === 'auto-high' || input.origin === 'auto-low' })
    if (!verdict.accepted) {
      throw new MemoryError(`memory rejected by noise filter: ${verdict.reason}`, 'MEMORY_NOISE_REJECTED')
    }
    const { workspaceKey, projectRoot } = input.scope === 'project'
      ? await this.resolveOptionalWorkspace(input.cwd, input.workspaceKey, signal)
      : { workspaceKey: undefined, projectRoot: input.cwd === undefined ? process.cwd() : resolve(input.cwd) }
    if (input.scope === 'project' && workspaceKey === undefined) {
      throw new MemoryError('project-scoped memory write requires cwd or workspaceKey', 'MEMORY_INVALID_INPUT')
    }

    const title = input.title.trim()
    const summary = input.summary.trim()
    const content = input.content.trim()
    const now = Date.now()

    let existing: MemoryEntry | undefined
    if (input.id !== undefined) {
      assertSafeEntryId(input.id)
      existing = this.table.get(input.id)
    } else {
      const loweredTitle = title.toLowerCase()
      existing = this.bucketEntries(input.scope, workspaceKey).find(
        entry => entry.state !== 'archived' && entry.title.trim().toLowerCase() === loweredTitle,
      )
    }

    if (existing === undefined) {
      const activeCount = this.bucketEntries(input.scope, workspaceKey).filter(entry => entry.state !== 'archived').length
      if (activeCount >= this.maxEntriesPerScope) {
        throw new MemoryError(
          `scope ${input.scope} reached maxEntriesPerScope (${String(this.maxEntriesPerScope)})`,
          'MEMORY_INVALID_INPUT',
        )
      }
    }

    const verifiedPaths = input.verifiedPaths !== undefined
      ? await this.fingerprintAll(input.verifiedPaths, projectRoot, signal)
      : existing?.verifiedPaths ?? []
    const nextState = input.state ?? existing?.state ?? 'active'
    const id = existing?.id ?? input.id ?? MemoryId(`mem-${randomUUID().slice(0, 12)}`)
    const sourceSessionId = input.sourceSessionId ?? existing?.sourceSessionId
    const entry = await this.persistEntry({
      id,
      scope: input.scope,
      ...(input.scope === 'project' && workspaceKey !== undefined ? { workspaceKey } : {}),
      kind: input.kind,
      state: nextState,
      origin: input.origin ?? existing?.origin ?? 'explicit',
      title,
      summary,
      content,
      pinned: input.pinned ?? existing?.pinned ?? false,
      hitCount: existing?.hitCount ?? 0,
      ...(existing?.lastHitAt === undefined ? {} : { lastHitAt: existing.lastHitAt }),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
      verifiedPaths,
      ...(nextState === 'stale' && existing?.staleReason !== undefined ? { staleReason: existing.staleReason } : {}),
    })
    const movedScope = existing !== undefined
      && (existing.scope !== entry.scope || existing.workspaceKey !== entry.workspaceKey)
    if (movedScope && existing !== undefined) {
      const oldLayout = resolveScopeLayout(this.root, existing.scope, existing.workspaceKey)
      await removeIfExists(oldLayout.entryPath(existing.id))
      await this.rewriteIndex(existing.scope, existing.workspaceKey)
    }
    await this.rewriteIndex(entry.scope, entry.workspaceKey)
    this.bumpVersion()
    return entry
  }

  /** Reconcile human-edited Markdown files from one scope directory into the ledger. */
  private async reconcileScope(
    scope: MemoryScope,
    workspaceKey: MemoryWorkspaceKey | undefined,
    reconciled: MemoryId[],
  ): Promise<void> {
    const layout = resolveScopeLayout(this.root, scope, workspaceKey)
    const files = await listEntryMarkdownFiles(layout.entriesDir)
    const seenIds = new Set<MemoryId>()
    let nonArchivedCount = this.bucketEntries(scope, workspaceKey).filter(entry => entry.state !== 'archived').length

    for (const filePath of files) {
      let diskEntry: MemoryEntry
      try {
        diskEntry = parseMemoryEntry(await readUtf8File(filePath))
        assertSafeEntryId(diskEntry.id)
      } catch (error) {
        this.ctx.logger.warn(`memory-local: skipping unreadable memory file ${filePath}: ${String(error)}`)
        continue
      }
      const fileStem = basename(filePath, '.md')
      if (fileStem !== diskEntry.id) {
        this.ctx.logger.warn(
          `memory-local: skipping memory file ${filePath}: filename stem "${fileStem}" does not match id "${diskEntry.id}"`,
        )
        continue
      }
      seenIds.add(diskEntry.id)
      const ledgerEntry = this.table.get(diskEntry.id)
      if (ledgerEntry === undefined && diskEntry.state !== 'archived' && nonArchivedCount >= this.maxEntriesPerScope) {
        this.ctx.logger.warn(
          `memory-local: skipping memory file ${filePath}: scope ${scope} reached maxEntriesPerScope (${String(this.maxEntriesPerScope)})`,
        )
        continue
      }
      const verifiedPathsChanged = ledgerEntry !== undefined
        && JSON.stringify(diskEntry.verifiedPaths) !== JSON.stringify(ledgerEntry.verifiedPaths)
      const changed = ledgerEntry === undefined
        || diskEntry.title !== ledgerEntry.title
        || diskEntry.summary !== ledgerEntry.summary
        || diskEntry.content !== ledgerEntry.content
        || diskEntry.kind !== ledgerEntry.kind
        || diskEntry.pinned !== ledgerEntry.pinned
        || diskEntry.state !== ledgerEntry.state
        || diskEntry.staleReason !== ledgerEntry.staleReason
        || verifiedPathsChanged
      if (!changed) continue
      const merged: MemoryEntry = compactEntry({
        ...diskEntry,
        scope,
        ...(scope === 'project' && workspaceKey !== undefined ? { workspaceKey } : {}),
        updatedAt: Math.max(diskEntry.updatedAt, ledgerEntry?.updatedAt ?? 0, Date.now()),
      })
      const wasNonArchived = ledgerEntry !== undefined && ledgerEntry.state !== 'archived'
      const isNonArchived = merged.state !== 'archived'
      if (!wasNonArchived && isNonArchived) nonArchivedCount += 1
      else if (wasNonArchived && !isNonArchived) nonArchivedCount -= 1
      await this.table.put(merged.id, merged)
      reconciled.push(merged.id)
    }

    for (const ledgerEntry of this.bucketEntries(scope, workspaceKey)) {
      if (!seenIds.has(ledgerEntry.id)) {
        await this.table.delete(ledgerEntry.id)
        reconciled.push(ledgerEntry.id)
      }
    }
    if (reconciled.length > 0) this.bumpVersion()
  }

  /** Check drift and decay while already holding the serialization queue. */
  private async maintainUnlocked(cwd: string, signal: AbortSignal | undefined): Promise<MemoryMaintenanceReport> {
    const { workspaceKey, projectRoot } = await this.resolveWorkspace(cwd, signal)
    const reconciledFromDisk: MemoryId[] = []
    await this.reconcileScope('user', undefined, reconciledFromDisk)
    await this.reconcileScope('project', workspaceKey, reconciledFromDisk)

    const targets = this.allEntries().filter(entry =>
      entry.scope === 'user' || entry.workspaceKey === workspaceKey,
    )
    const fs = this.optionalFs()
    const nowMs = Date.now()
    const markedStale: MemoryId[] = []
    const archivedByDecay: MemoryId[] = []
    let checkedCount = 0

    for (const entry of targets) {
      signal?.throwIfAborted()
      if (entry.state !== 'active') continue
      checkedCount += 1
      let staleReason: string | undefined
      for (const vp of entry.verifiedPaths) {
        if (!vp.exists) continue
        const current = await fingerprintPath(vp.path, projectRoot, fs, signal)
        if (!current.exists) {
          staleReason = `missing path: ${vp.path}`
          break
        }
        if ((vp.sha256 !== undefined && current.sha256 !== vp.sha256)
          || (vp.size !== undefined && current.size !== vp.size)) {
          staleReason = `modified path: ${vp.path}`
          break
        }
      }
      if (staleReason !== undefined) {
        await this.persistEntry({
          ...entry,
          state: 'stale',
          staleReason,
          updatedAt: nowMs,
        })
        markedStale.push(entry.id)
        continue
      }
      if (isEligibleForDecay(entry, nowMs, this.archiveAfterDays)) {
        await this.persistEntry({
          ...entry,
          state: 'archived',
          updatedAt: nowMs,
        })
        archivedByDecay.push(entry.id)
      }
    }

    await this.rewriteIndex('user', undefined)
    await this.rewriteIndex('project', workspaceKey)
    return { workspaceKey, checkedCount, markedStale, archivedByDecay, reconciledFromDisk }
  }

  /** @inheritdoc */
  override async resolveWorkspace(cwd: string, signal?: AbortSignal): Promise<MemoryResolvedWorkspace> {
    return resolveWorkspaceKey(cwd, this.optionalFs(), signal)
  }

  /** @inheritdoc */
  override async buildBaseline(cwd: string, signal?: AbortSignal): Promise<MemoryBaselineSnapshot> {
    return this.enqueue(async () => {
      const report = await this.maintainUnlocked(cwd, signal)
      const userRendered = renderMemoryIndex(
        this.bucketEntries('user', undefined),
        this.maxIndexBytes,
        'User Memory',
      )
      const projectRendered = renderMemoryIndex(
        this.bucketEntries('project', report.workspaceKey),
        this.maxIndexBytes,
        `Project Memory (${report.workspaceKey})`,
      )
      const rawCombined = [userRendered.text, projectRendered.text]
        .filter(section => section.length > 0)
        .join('\n\n')
      const text = escapeSystemReminder(rawCombined)
      const digest = createHash('sha256').update(text).digest('hex').slice(0, 16)
      return {
        workspaceKey: report.workspaceKey,
        text,
        digest,
        userEntryIds: userRendered.includedIds,
        projectEntryIds: projectRendered.includedIds,
        totalBytes: Buffer.byteLength(text, 'utf8'),
      }
    })
  }

  /** @inheritdoc */
  override async search(request: MemorySearchRequest, signal?: AbortSignal): Promise<MemorySearchHit[]> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const { workspaceKey } = await this.resolveOptionalWorkspace(request.cwd, request.workspaceKey, signal)
      const terms = request.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
      const includeArchived = request.includeArchived ?? false
      const includeCandidates = request.includeCandidates ?? false
      const includeStale = request.includeStale ?? true
      const limit = request.limit ?? DEFAULT_SEARCH_LIMIT
      const recordHit = request.recordHit ?? true

      const candidates = this.allEntries().filter((entry) => {
        if (request.scope !== undefined && entry.scope !== request.scope) return false
        if (entry.scope === 'project' && workspaceKey !== undefined && entry.workspaceKey !== workspaceKey) return false
        if (request.kind !== undefined && entry.kind !== request.kind) return false
        if (entry.state === 'archived' && !includeArchived) return false
        if (entry.state === 'candidate' && !includeCandidates) return false
        if (entry.state === 'stale' && !includeStale) return false
        return true
      })

      const scored: MemorySearchHit[] = []
      for (const entry of candidates) {
        const score = scoreEntry(entry, terms)
        if (score > 0) scored.push({ entry, score })
      }
      scored.sort((left, right) => {
        if (left.score !== right.score) return right.score - left.score
        return compareDisplayOrder(left.entry, right.entry)
      })
      const sliced = scored.slice(0, Math.max(0, limit))
      if (!recordHit || sliced.length === 0) return sliced

      const now = Date.now()
      const updatedHits: MemorySearchHit[] = []
      const pendingUpdates: Array<[MemoryId, MemoryEntry]> = []
      for (const hit of sliced) {
        const updated = compactEntry({
          ...hit.entry,
          hitCount: hit.entry.hitCount + 1,
          lastHitAt: now,
        })
        pendingUpdates.push([updated.id, updated])
        updatedHits.push({ entry: updated, score: hit.score })
      }
      for (const [id, updated] of pendingUpdates) {
        await this.table.put(id, updated)
      }
      return updatedHits
    })
  }

  /** @inheritdoc */
  override async get(id: MemoryId, options?: MemoryGetOptions, signal?: AbortSignal): Promise<MemoryEntry | undefined> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const entry = this.table.get(id)
      if (entry === undefined) return undefined
      if (options?.recordHit === false) return entry
      const updated = await this.persistEntry({
        ...entry,
        hitCount: entry.hitCount + 1,
        lastHitAt: Date.now(),
      })
      await this.rewriteIndex(updated.scope, updated.workspaceKey)
      return updated
    })
  }

  /** @inheritdoc */
  override async write(input: MemoryWriteInput, signal?: AbortSignal): Promise<MemoryEntry> {
    return this.enqueue(() => this.writeUnlocked(input, signal))
  }

  /** @inheritdoc */
  override async admitExtracted(
    cwd: string,
    candidates: readonly MemoryExtractedCandidate[],
    sourceSessionId?: SessionId,
    signal?: AbortSignal,
  ): Promise<MemoryAdmissionResult[]> {
    return this.enqueue(async () => {
      const { workspaceKey } = await this.resolveWorkspace(cwd, signal)
      const results: MemoryAdmissionResult[] = []
      for (const candidate of candidates) {
        signal?.throwIfAborted()
        const noise = evaluateNoiseAdmission(candidate)
        if (!noise.accepted) {
          results.push({ status: 'rejected', reason: noise.reason })
          continue
        }
        const admission = classifyAutoAdmission(candidate)
        const loweredTitle = candidate.title.trim().toLowerCase()
        const bucket = candidate.scope === 'project' ? workspaceKey : undefined
        const existing = this.bucketEntries(candidate.scope, bucket).find(
          entry => entry.title.trim().toLowerCase() === loweredTitle,
        )
        if (existing?.state === 'archived') {
          results.push({ status: 'rejected', reason: 'matching entry is archived' })
          continue
        }
        const nextOrigin = existing !== undefined && (existing.origin === 'explicit' || existing.origin === 'user')
          ? existing.origin
          : existing?.origin === 'auto-high'
            ? 'auto-high'
            : admission.origin
        const nextState = existing !== undefined && (existing.pinned || existing.state === 'active')
          ? 'active'
          : admission.state
        try {
          const entry = await this.writeUnlocked({
            ...(existing === undefined ? {} : { id: existing.id }),
            scope: candidate.scope,
            ...(candidate.scope === 'project' ? { workspaceKey } : {}),
            cwd,
            kind: candidate.kind,
            state: nextState,
            origin: nextOrigin,
            title: candidate.title,
            summary: candidate.summary,
            content: candidate.content,
            ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
            ...(candidate.verifiedPaths === undefined ? {} : { verifiedPaths: candidate.verifiedPaths }),
          }, signal)
          results.push({ status: existing === undefined ? 'admitted' : 'updated', entry })
        } catch (error) {
          if (error instanceof MemoryError) {
            results.push({ status: 'rejected', reason: error.message })
            continue
          }
          throw error
        }
      }
      return results
    })
  }

  /** @inheritdoc */
  override async setPinned(id: MemoryId, pinned: boolean, signal?: AbortSignal): Promise<MemoryEntry> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const existing = this.requireEntry(id)
      const updated = await this.persistEntry({
        ...existing,
        pinned,
        updatedAt: Date.now(),
      })
      await this.rewriteIndex(updated.scope, updated.workspaceKey)
      this.bumpVersion()
      return updated
    })
  }

  /** @inheritdoc */
  override async promote(id: MemoryId, signal?: AbortSignal): Promise<MemoryEntry> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const existing = this.requireEntry(id)
      const { staleReason: _dropped, ...rest } = existing
      const updated = await this.persistEntry({
        ...rest,
        state: 'active',
        updatedAt: Date.now(),
      })
      await this.rewriteIndex(updated.scope, updated.workspaceKey)
      this.bumpVersion()
      return updated
    })
  }

  /** @inheritdoc */
  override async archive(id: MemoryId, signal?: AbortSignal): Promise<MemoryEntry> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const existing = this.requireEntry(id)
      const updated = await this.persistEntry({
        ...existing,
        state: 'archived',
        updatedAt: Date.now(),
      })
      await this.rewriteIndex(updated.scope, updated.workspaceKey)
      this.bumpVersion()
      return updated
    })
  }

  /** @inheritdoc */
  override async delete(id: MemoryId, signal?: AbortSignal): Promise<boolean> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const existing = this.table.get(id)
      if (existing === undefined) return false
      const layout = resolveScopeLayout(this.root, existing.scope, existing.workspaceKey)
      await removeIfExists(layout.entryPath(existing.id))
      await this.table.delete(existing.id)
      await this.rewriteIndex(existing.scope, existing.workspaceKey)
      this.bumpVersion()
      return true
    })
  }

  /** @inheritdoc */
  override async list(filter?: MemoryListFilter, signal?: AbortSignal): Promise<MemoryEntry[]> {
    signal?.throwIfAborted()
    const { workspaceKey } = await this.resolveOptionalWorkspace(filter?.cwd, filter?.workspaceKey, signal)
    const stateFilter = filter?.state ?? 'all'
    const kindFilter: MemoryKind | undefined = filter?.kind
    return this.allEntries()
      .filter((entry) => {
        if (filter?.scope !== undefined && entry.scope !== filter.scope) return false
        if (entry.scope === 'project' && workspaceKey !== undefined && entry.workspaceKey !== workspaceKey) return false
        if (kindFilter !== undefined && entry.kind !== kindFilter) return false
        if (stateFilter !== 'all' && entry.state !== stateFilter) return false
        return true
      })
      .toSorted(compareDisplayOrder)
  }

  /** @inheritdoc */
  override async maintain(cwd: string, signal?: AbortSignal): Promise<MemoryMaintenanceReport> {
    return this.enqueue(() => this.maintainUnlocked(cwd, signal))
  }

  /** @inheritdoc */
  override async dashboard(cwd: string, signal?: AbortSignal): Promise<MemoryDashboardSnapshot> {
    const resolved = await this.resolveWorkspace(cwd, signal)
    const entries = await this.list({ workspaceKey: resolved.workspaceKey, state: 'all' }, signal)
    const counts: { active: number; candidate: number; stale: number; archived: number } = {
      active: 0,
      candidate: 0,
      stale: 0,
      archived: 0,
    }
    for (const entry of entries) {
      counts[entry.state] += 1
    }
    const userRendered = renderMemoryIndex(
      entries.filter(entry => entry.scope === 'user'),
      this.maxIndexBytes,
      'User Memory',
    )
    const projectRendered = renderMemoryIndex(
      entries.filter(entry => entry.scope === 'project'),
      this.maxIndexBytes,
      `Project Memory (${resolved.workspaceKey})`,
    )
    const combined = escapeSystemReminder(
      [userRendered.text, projectRendered.text].filter(Boolean).join('\n\n'),
    )
    const frozenCounts: MemoryDashboardCounts = { ...counts }
    return {
      workspaceKey: resolved.workspaceKey,
      projectRoot: resolved.projectRoot,
      counts: frozenCounts,
      baselineBytes: Buffer.byteLength(combined, 'utf8'),
      entries,
    }
  }
}

export default LocalMemoryService
