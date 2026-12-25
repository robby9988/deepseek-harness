/**
 * Host reader of configured skill sources for the skill market and the `skill_market` tool: bounded search, audited
 * preview, and install into a scope the skill manager owns.
 * @module @deepseek-ai/dsh-skill-market
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  auditSkillTree, DEFAULT_BLOCKED_SKILL_HOSTS, detectSkillPackGuides, isBinaryBytes,
  type SkillTreeInput,
} from '@deepseek-ai/dsh-skill-audit'
import type { SkillFileDiff, SkillFilePreview, SkillScope } from '@deepseek-ai/dsh-skill-manager/types'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
// Type-only: `settings.update`, the Loader's `loader/volatile-update` event, and the `skillManager` service.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-skill-manager'
import {
  builtInAdapters,
  type SkillSourceAdapter, type SkillSourceListing, type SkillSourceOptions, type SkillSourceTree,
} from './adapters.ts'
import type {
  SkillMarketEntry, SkillMarketInspection, SkillMarketInspectRequest, SkillMarketInstallRequest,
  SkillMarketInstallResult, SkillMarketQuery, SkillMarketSearchResult, SkillMarketSourceConfig,
  SkillMarketSourceSummary,
} from './types.ts'

export type * from './types.ts'
export type { SkillSourceAdapter, SkillSourceListing, SkillSourceOptions, SkillSourceTree } from './adapters.ts'
export { SkillMarketError, type SkillMarketErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Configured skill sources and the entries they offer. */
    skillMarket: SkillMarket
  }
}

/** One source as a configuration file or Settings writes it. */
const SOURCE = z.object({
  id: z.string().required(),
  kind: z.string().required(),
  url: z.string().required(),
  title: z.string(),
})

/** Source ids Settings accepts: lowercase letters, digits, and dashes. */
const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u

/** Largest page one search returns. */
const MAX_PAGE = 100

/** Page size a search uses when the request names none. */
const DEFAULT_PAGE = 25

/** One source as a Remote call sends it. */
const WIRE_SOURCES = zod.array(zod.object({
  id: zod.string(),
  kind: zod.string(),
  url: zod.string(),
  title: zod.string().optional(),
}))

/** One search request as a Remote call sends it. */
const WIRE_QUERY = zod.object({
  text: zod.string().default(''),
  offset: zod.number().int().min(0).default(0),
  limit: zod.number().int().min(1).max(MAX_PAGE).default(DEFAULT_PAGE),
  refresh: zod.boolean().optional(),
  workspacePath: zod.string().optional(),
})

/** One inspect request as a Remote call sends it. */
const WIRE_INSPECT = zod.object({
  scope: zod.enum(['user', 'workspace', 'session']).optional(),
  workspacePath: zod.string().optional(),
  refresh: zod.boolean().optional(),
})

/** One install request as a Remote call sends it. */
const WIRE_INSTALL = zod.object({
  scope: zod.enum(['user', 'workspace', 'session']),
  workspacePath: zod.string().optional(),
  modelInvocable: zod.boolean().optional(),
  acknowledgedAuditDigest: zod.string().optional(),
})

/** One cached read with the moment it stops being usable. */
interface Cached<T> {
  readonly value: T
  readonly expiresAt: number
}

/** One tree's files in the two shapes the manager and the audit read. */
interface EncodedTree {
  readonly files: Record<string, string>
  readonly binaryFiles?: Record<string, string>
}

/** Configured sources and read limits. */
export interface Config {
  /** Sources in display order; Settings and `setSources` write this field without remounting the service. */
  sources: Volatile<SkillMarketSourceConfig[]>
  /** Longest one source request may take. */
  fetchTimeoutMs: number
  /** Most bytes one index document may hold. */
  maxIndexBytes: number
  /** Most bytes one archive response and its extracted files may hold. */
  maxArchiveBytes: number
  /** Most regular files one archive may hold. */
  maxArchiveFiles: number
  /** Most bytes one entry's files may hold. */
  maxSkillBytes: number
  /** Most files one entry may hold. */
  maxFiles: number
  /** Most bytes one previewed file may carry. */
  maxPreviewFileBytes: number
  /** How long one listing or fetched tree stays usable. */
  cacheTtlMs: number
  /** Maximum number of source listings retained in memory. */
  maxCachedListings: number
  /** Maximum number of fetched skill trees retained in memory. */
  maxCachedTrees: number
  /** Hosts refused before a request is made. */
  blockedHosts: string[]
  /** Allow loopback, private, link-local, and metadata addresses; defaults to `false`. */
  allowPrivateHosts: boolean
}

/** The `skill-market/invalid-request` failure of one field. */
function invalidRequest(field: string, reason: string): RemoteError<'skill-market/invalid-request'> {
  return new RemoteError('skill-market/invalid-request', `${field}: ${reason}`, { field, reason })
}

/** The `skill-market/too-large` failure of one read. */
function tooLarge(url: string, limit: number): RemoteError<'skill-market/too-large'> {
  return new RemoteError('skill-market/too-large', `${url} exceeds the limit of ${String(limit)}`, { url, limit })
}

/** Whether one entry's text fields hold the search needle. */
function matches(entry: SkillMarketEntry, needle: string): boolean {
  const haystack = [entry.id, entry.name, entry.description ?? '', entry.author ?? '', entry.sourceUrl, ...entry.tags]
  return haystack.join('\n').toLowerCase().includes(needle)
}

/** One tree's files keyed by skill-relative path, as the audit reads them. */
function treeInput(files: ReadonlyMap<string, Uint8Array>): SkillTreeInput {
  const input: Record<string, string | Uint8Array> = {}
  for (const [path, bytes] of files) input[path] = bytes
  return input
}

/** Strict UTF-8 decoder that rejects invalid byte sequences so raw bytes remain intact. */
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

/** Default cap on cached listings retained in memory. */
const DEFAULT_MAX_CACHED_LISTINGS = 64

/** Default cap on cached trees retained in memory. */
const DEFAULT_MAX_CACHED_TREES = 64

/** Decode bytes as valid UTF-8 text, or return `undefined` when they are binary or invalid UTF-8. */
function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
  if (isBinaryBytes(bytes)) return undefined
  try {
    return FATAL_UTF8_DECODER.decode(bytes)
  } catch (error) {
    // Non-UTF-8 sequences must stay encoded as base64 bytes so digests match losslessly.
    void error
    return undefined
  }
}

/** One tree's files as UTF-8 text and base64 binary, as the manager reads them. */
function encodeTree(files: ReadonlyMap<string, Uint8Array>): EncodedTree {
  const text: Record<string, string> = {}
  const binary: Record<string, string> = {}
  for (const [path, bytes] of files) {
    const decoded = decodeStrictUtf8(bytes)
    if (decoded === undefined) binary[path] = Buffer.from(bytes).toString('base64')
    else text[path] = decoded
  }
  return { files: text, ...Object.keys(binary).length === 0 ? {} : { binaryFiles: binary } }
}

/** Total size of one tree's files. */
function totalBytes(files: ReadonlyMap<string, Uint8Array>): number {
  let total = 0
  for (const bytes of files.values()) total += bytes.byteLength
  return total
}

/** Files in path order, so one tree reads the same way every time. */
function ordered(files: ReadonlyMap<string, Uint8Array>): [string, Uint8Array][] {
  // Map keys are unique, so two paths never compare equal.
  return [...files].sort(([left], [right]) => (left < right ? -1 : 1))
}

/**
 * Reads configured skill sources within bounded host limits, audits candidate trees before any write,
 * and delegates confirmed installs to `ctx.skillManager`.
 */
export default class SkillMarket extends TypertRemoteService {
  static Config = z.object({
    sources: z.array(SOURCE).default([]).volatile(),
    fetchTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(15_000),
    maxIndexBytes: z.natural().min(1).default(4 * 1024 * 1024),
    maxArchiveBytes: z.natural().min(1).default(64 * 1024 * 1024),
    maxArchiveFiles: z.natural().min(1).default(20_000),
    maxSkillBytes: z.natural().min(1).default(5 * 1024 * 1024),
    maxFiles: z.natural().min(1).default(200),
    maxPreviewFileBytes: z.natural().min(1).default(256 * 1024),
    cacheTtlMs: z.natural().min(0).default(600_000),
    maxCachedListings: z.natural().min(1).default(DEFAULT_MAX_CACHED_LISTINGS),
    maxCachedTrees: z.natural().min(1).default(DEFAULT_MAX_CACHED_TREES),
    blockedHosts: z.array(z.string()).default([...DEFAULT_BLOCKED_SKILL_HOSTS]),
    allowPrivateHosts: z.boolean().default(false),
  })

  private readonly adapters = new Map<string, SkillSourceAdapter>()
  private readonly listings = new Map<string, Cached<SkillSourceListing>>()
  private readonly trees = new Map<string, Cached<SkillSourceTree>>()
  private readonly pendingListings = new Map<string, Promise<SkillSourceListing>>()
  private readonly pendingTrees = new Map<string, Promise<SkillSourceTree>>()
  private readonly lifetime = new AbortController()
  private readonly entryId: string | undefined

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'skillMarket')
    this.entryId = ctx.fiber.entry?.options.id
    for (const adapter of builtInAdapters()) this.registerAdapter(adapter)
    ctx.on('loader/volatile-update', () => {
      this.listings.clear()
      this.trees.clear()
      ctx.emit('skill-market/changed')
    })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Skill market disposed'))
      await Promise.allSettled([...this.pendingListings.values(), ...this.pendingTrees.values()])
    })
  }

  /**
   * Register one source adapter; a source selects an adapter by its `kind`.
   * @param adapter - the adapter to register; it replaces the adapter registered for the same kind.
   */
  registerAdapter(adapter: SkillSourceAdapter): void {
    this.adapters.set(adapter.kind, adapter)
    this.ctx.effect(() => () => {
      if (this.adapters.get(adapter.kind) === adapter) this.adapters.delete(adapter.kind)
    })
  }

  /**
   * List the configured sources.
   * @returns one summary per configured source, carrying the reason a source is unusable.
   */
  @Remote
  listSources(): SkillMarketSourceSummary[] {
    return this.sources().map((source) => {
      const problem = this.problemOf(source)
      return {
        id: source.id,
        kind: source.kind,
        url: source.url,
        ...source.title === undefined ? {} : { title: source.title },
        ...problem === undefined ? {} : { error: problem },
      }
    })
  }

  /**
   * Replace the configured sources in Settings.
   * @param sources - every source to configure; a source must be usable and carry a unique id.
   * @returns nothing once Settings holds the new list.
   * @throws {RemoteError} `skill-market/invalid-request` for a malformed list, `skill-market/invalid-source` for an
   *   unusable or duplicated source, and `skill-market/unavailable` when Settings cannot write this plugin.
   */
  @Remote
  async setSources(sources: SkillMarketSourceConfig[]): Promise<void> {
    const parsed = WIRE_SOURCES.safeParse(sources)
    if (!parsed.success) throw invalidRequest('sources', 'every source needs a string id, kind, and url')
    const ids = new Set<string>()
    for (const source of parsed.data) {
      const reason = !SOURCE_ID.test(source.id)
        ? 'the id must be lowercase letters, digits, and dashes'
        : ids.has(source.id)
          ? 'another source already carries this id'
          : this.problemOf(source)
      if (reason !== undefined) {
        throw new RemoteError('skill-market/invalid-source', `${source.id}: ${reason}`, { sourceId: source.id, reason })
      }
      ids.add(source.id)
    }
    const settings = this.ctx.get('settings')
    if (settings === undefined || this.entryId === undefined) {
      throw new RemoteError('skill-market/unavailable', 'Settings cannot write this plugin\'s sources', { service: 'settings', reason: 'not-mounted' })
    }
    await settings.update(this.entryId, { sources: parsed.data })
  }

  /**
   * Search one source's entries.
   * @param sourceId - the id of a configured source.
   * @param query - the text to match, the page to return, and whether to bypass the cache.
   * @returns one page of matching entries, the scopes each is installed in, and what the source could not describe.
   * @throws {RemoteError} `skill-market/unknown-source`, `skill-market/invalid-source`, `skill-market/invalid-request`
   *   for a malformed query, and the source's own fetch failures.
   */
  @Remote
  async search(sourceId: string, query: SkillMarketQuery): Promise<SkillMarketSearchResult> {
    const parsed = WIRE_QUERY.safeParse(query)
    if (!parsed.success) {
      throw invalidRequest('query', `offset must be a non-negative integer and limit an integer from 1 to ${String(MAX_PAGE)}`)
    }
    const { text, offset, limit, refresh, workspacePath } = parsed.data
    const { source, adapter } = this.resolve(sourceId)
    const listing = await this.cached(
      this.listings,
      this.pendingListings,
      `${source.id}\n${text}`,
      refresh ?? false,
      this.config.maxCachedListings,
      () => adapter.list(source, this.options(text)),
    )
    const needle = text.trim().toLowerCase()
    const matched = listing.entries.filter(entry => needle === '' || matches(entry, needle))
    const entries = matched.slice(offset, offset + limit)
    return {
      sourceId,
      entries,
      total: matched.length,
      nextOffset: offset + entries.length < matched.length ? offset + entries.length : null,
      installedScopes: await this.installedScopes(entries, workspacePath),
      warnings: listing.warnings,
    }
  }

  /**
   * Read one entry's files, audit them, and compare them with an installed skill.
   * @param sourceId - the id of a configured source.
   * @param entryId - the id of an entry that source lists.
   * @param request - the scope to compare against, and whether to bypass the cache.
   * @returns the entry, bounded file previews, the audit report, and the lock fields its source records.
   * @throws {RemoteError} `skill-market/unknown-source`, `skill-market/invalid-source`, `skill-market/unknown-entry`,
   *   `skill-market/invalid-entry`, `skill-market/too-large`, and the source's own fetch failures.
   */
  @Remote
  async inspect(sourceId: string, entryId: string, request: SkillMarketInspectRequest): Promise<SkillMarketInspection> {
    const parsed = WIRE_INSPECT.safeParse(request)
    if (!parsed.success) throw invalidRequest('request', 'scope must be user, workspace, or session')
    const { source, adapter } = this.resolve(sourceId)
    const tree = await this.cached(
      this.trees,
      this.pendingTrees,
      `${source.id}\n${entryId}`,
      parsed.data.refresh ?? false,
      this.config.maxCachedTrees,
      () => adapter.fetch(source, entryId, this.options('')),
    )
    const files = this.bounded(tree)
    const audit = auditSkillTree(treeInput(files))
    const diff = await this.diff(tree.entry.name, parsed.data.scope, parsed.data.workspacePath, files)
    return {
      entry: tree.entry,
      files: this.previews(files),
      ...diff === undefined ? {} : { diff },
      audit,
      totalBytes: totalBytes(files),
      origin: tree.origin,
      packGuides: detectSkillPackGuides([...files.keys()]),
    }
  }

  /**
   * Install one entry into a managed scope.
   * @param sourceId - the id of a configured source.
   * @param entryId - the id of an entry that source lists.
   * @param request - the scope, its workspace path, the model-invocation policy, and the audit digest the user
   *   acknowledged.
   * @returns the installed entry, the audit report that admitted it, and its lock entry.
   * @throws {RemoteError} the `inspect` failures, `skill-market/unavailable` when no skill manager is mounted,
   *   `skill-market/audit-blocked`, `skill-market/confirmation-required`, and the manager's own install failures.
   */
  @Remote
  async installSkill(sourceId: string, entryId: string, request: SkillMarketInstallRequest): Promise<SkillMarketInstallResult> {
    const parsed = WIRE_INSTALL.safeParse(request)
    if (!parsed.success) throw invalidRequest('request', 'scope must be user, workspace, or session')
    const { scope, workspacePath, modelInvocable, acknowledgedAuditDigest } = parsed.data
    if (scope === 'workspace' && workspacePath === undefined) {
      throw invalidRequest('workspacePath', 'the workspace scope needs a workspace path')
    }
    const manager = this.ctx.get('skillManager')
    if (manager === undefined) {
      throw new RemoteError('skill-market/unavailable', 'No skill manager is mounted', { service: 'skillManager', reason: 'not-mounted' })
    }
    const { source, adapter } = this.resolve(sourceId)
    const tree = await this.cached(
      this.trees,
      this.pendingTrees,
      `${source.id}\n${entryId}`,
      false,
      this.config.maxCachedTrees,
      () => adapter.fetch(source, entryId, this.options('')),
    )
    const files = this.bounded(tree)
    const report = auditSkillTree(treeInput(files))
    const name = tree.entry.name
    if (report.blocked) {
      throw new RemoteError('skill-market/audit-blocked', `The audit blocked ${name}`, { name, report })
    }
    if (report.requiresConfirmation && acknowledgedAuditDigest !== report.digest) {
      throw new RemoteError('skill-market/confirmation-required', `Installing ${name} needs the acknowledged audit digest ${report.digest}`, { name, report })
    }
    const encoded = encodeTree(files)
    const result = await manager.installSkill({
      name,
      scope,
      files: encoded.files,
      ...encoded.binaryFiles === undefined ? {} : { binaryFiles: encoded.binaryFiles },
      lock: tree.origin,
      acknowledgedAuditDigest: report.digest,
      ...workspacePath === undefined ? {} : { workspacePath },
      ...modelInvocable === undefined ? {} : { modelInvocable },
    })
    return {
      entry: result.entry,
      audit: result.report,
      lock: result.entry.lock ?? { ...tree.origin, computedHash: report.digest },
      ...result.snapshotCreated === undefined ? {} : { snapshotCreated: result.snapshotCreated },
    }
  }

  /** Configured sources with their first occurrence of each id. */
  private sources(): SkillMarketSourceConfig[] {
    const seen = new Set<string>()
    return this.config.sources.get().filter((source) => {
      if (seen.has(source.id)) return false
      seen.add(source.id)
      return true
    })
  }

  /** The bounds one source read obeys. */
  private options(text: string): SkillSourceOptions {
    return {
      signal: this.lifetime.signal,
      text,
      timeoutMs: this.config.fetchTimeoutMs,
      maxIndexBytes: this.config.maxIndexBytes,
      maxArchiveBytes: this.config.maxArchiveBytes,
      maxArchiveFiles: this.config.maxArchiveFiles,
      blockedHosts: this.config.blockedHosts,
      allowPrivateHosts: this.config.allowPrivateHosts,
    }
  }

  /** Why one configured source is unusable, or `undefined` when it is usable. */
  private problemOf(source: Pick<SkillMarketSourceConfig, 'id' | 'kind' | 'url'>): string | undefined {
    const adapter = this.adapters.get(source.kind)
    if (adapter === undefined) return `unknown source kind ${source.kind}`
    return adapter.problem(source, this.options(''))
  }

  /** One configured source and the adapter that reads it. */
  private resolve(sourceId: string): { readonly source: SkillMarketSourceConfig; readonly adapter: SkillSourceAdapter } {
    const source = this.sources().find(candidate => candidate.id === sourceId)
    if (source === undefined) {
      throw new RemoteError('skill-market/unknown-source', `No configured skill source has id ${sourceId}`, { sourceId })
    }
    const adapter = this.adapters.get(source.kind)
    if (adapter === undefined) {
      const reason = `unknown source kind ${source.kind}`
      throw new RemoteError('skill-market/invalid-source', `${source.id}: ${reason}`, { sourceId, reason })
    }
    const problem = adapter.problem(source, this.options(''))
    if (problem !== undefined) {
      throw new RemoteError('skill-market/invalid-source', `${source.id}: ${problem}`, { sourceId, reason: problem })
    }
    return { source, adapter }
  }

  /**
   * Read one value through its cache, sharing one read between concurrent callers.
   * @param cache - the values already read.
   * @param pending - the reads in flight.
   * @param key - what the value is cached under.
   * @param refresh - whether to read again even when a cached value is still usable.
   * @param read - reads the value from its source.
   * @returns the cached or freshly read value.
   */
  private async cached<T>(
    cache: Map<string, Cached<T>>,
    pending: Map<string, Promise<T>>,
    key: string,
    refresh: boolean,
    maxEntries: number,
    read: () => Promise<T>,
  ): Promise<T> {
    if (!refresh) {
      const cached = cache.get(key)
      if (cached !== undefined && cached.expiresAt > Date.now()) {
        // Refresh insertion order to maintain LRU eviction.
        cache.delete(key)
        cache.set(key, cached)
        return cached.value
      }
    }
    const inFlight = pending.get(key)
    if (inFlight !== undefined) return await inFlight
    const started = read().then((value) => {
      cache.delete(key)
      cache.set(key, { value, expiresAt: Date.now() + this.config.cacheTtlMs })
      while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value as string
        cache.delete(oldest)
      }
      return value
    }).finally(() => {
      pending.delete(key)
    })
    pending.set(key, started)
    return await started
  }

  /** One entry's files, checked against the per-entry bounds. */
  private bounded(tree: SkillSourceTree): Map<string, Uint8Array> {
    const files = new Map(tree.files)
    if (files.size > this.config.maxFiles) throw tooLarge(tree.entry.sourceUrl, this.config.maxFiles)
    const bytes = totalBytes(files)
    if (bytes > this.config.maxSkillBytes) throw tooLarge(tree.entry.sourceUrl, this.config.maxSkillBytes)
    return files
  }

  /** Bounded text previews of one entry's files, in path order. */
  private previews(files: ReadonlyMap<string, Uint8Array>): SkillFilePreview[] {
    const cap = this.config.maxPreviewFileBytes
    return ordered(files).map(([path, bytes]) => {
      const truncated = bytes.byteLength > cap
      const content = decodeStrictUtf8(truncated ? bytes.subarray(0, cap) : bytes)
      const binary = content === undefined
      return { path, size: bytes.byteLength, binary, truncated, ...content === undefined ? {} : { content } }
    })
  }

  /** The scopes each entry is already installed in, keyed by entry id. */
  private async installedScopes(
    entries: readonly SkillMarketEntry[],
    workspacePath?: string,
  ): Promise<Record<string, readonly SkillScope[]>> {
    const manager = this.ctx.get('skillManager')
    if (manager === undefined) return {}
    const byName = new Map<string, SkillScope[]>()
    for (const installed of await manager.list(workspacePath === undefined ? {} : { workspacePath })) {
      byName.set(installed.name, [...byName.get(installed.name) ?? [], installed.scope])
    }
    const scopes: Record<string, readonly SkillScope[]> = {}
    for (const entry of entries) {
      const found = byName.get(entry.name)
      if (found !== undefined) scopes[entry.id] = found
    }
    return scopes
  }

  /** How one entry's files differ from the installed skill of the same name, when one is installed in the scope. */
  private async diff(
    name: string, scope: SkillScope | undefined, workspacePath: string | undefined, files: ReadonlyMap<string, Uint8Array>,
  ): Promise<readonly SkillFileDiff[] | undefined> {
    const manager = this.ctx.get('skillManager')
    if (manager === undefined || scope === undefined) return undefined
    const installed = await manager.list({ ...workspacePath === undefined ? {} : { workspacePath } })
    if (!installed.some(entry => entry.name === name && entry.scope === scope)) return undefined
    const encoded = encodeTree(files)
    return await manager.previewDiff({
      name,
      scope,
      files: encoded.files,
      ...encoded.binaryFiles === undefined ? {} : { binaryFiles: encoded.binaryFiles },
      ...workspacePath === undefined ? {} : { workspacePath },
    })
  }
}
