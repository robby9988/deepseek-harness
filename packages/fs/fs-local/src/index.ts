/**
 * Host-filesystem implementation of `ctx.fs`. Realpath-derived target identity makes aliases
 * share stale guards, and writes through a symlink update its target without replacing the link.
 * @module @deepseek-ai/dsh-fs-local
 */

import { applyHunks } from '@deepseek-ai/dsh-fs-patch'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { Context } from '@deepseek-ai/cordis'
import { constants as bufferConstants } from 'node:buffer'
import { once } from 'node:events'
import { watch } from 'chokidar'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { FileSystem, FsError, type FsVersion } from '@deepseek-ai/dsh-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  FsCheckpointId,
  FsCheckpointRollbackReport,
  FsCheckpointSummary,
  FsCompanionMetadata,
  FsCompanionMetadataRead,
  FsDeleteOutcome,
  FsMoveOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsPathInfo,
  FsTarget,
  FsTargetKey,
  FsWriteIntent,
  FsWriteBytesOutcome,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import {
  applyLiteralEdit,
  expandHomePrefix,
  listDirectory,
  localDisplayPath,
  normalizeLineEndings,
  probe,
  probeNoFollow,
  readForEdit,
  readByteWindow,
  readTextForDiff,
  readWholeBytes,
  readWholeText,
  resolveLocalTarget,
  restoreLineEndings,
  removeFile,
  streamWholeText,
  writeFileAtomic,
} from './fsio.ts'
import type { FsIoInternals, PathInfo } from './fsio.ts'
import { CheckpointStore, resolveCheckpointConfig } from './checkpoints.ts'
import type { CheckpointConfig, CheckpointInternals, ResolvedCheckpointConfig } from './checkpoints.ts'
import { createWindowsMetadataBackend } from './metadata-win32.ts'
import type { WindowsMetadataBackend } from './metadata-win32.ts'
import { ReadTextCache } from './read-cache.ts'

export type { CheckpointConfig, CheckpointInternals } from './checkpoints.ts'

/** Configuration for the local filesystem backend. */
export interface Config {
  /** Enable optional NTFS companion metadata on Windows; defaults to false. */
  metadataEnabled?: boolean
  /** Maximum complete metadata record bytes, including its content digest; defaults to 65536. */
  metadataMaxBytes?: number
  /** Maximum primary-file bytes hashed for one metadata operation; defaults to 16 MiB. */
  metadataMaxFileBytes?: number
  /** Maximum named/unnamed streams inspected by one metadata read; defaults to 128. */
  metadataMaxStreams?: number
  /** Base directory for relative paths. Defaults to `process.cwd()`. */
  cwd?: string
  /**
   * Exclusive UTF-8 byte limit on each overwrite-diff side, capped by the
   * runtime's safe allocation/decode maximum. Defaults to 10 MiB.
   */
  diffBasisMaxBytes?: number
  /** Optional owner-scoped file checkpoints; disabled by default. */
  checkpoints?: CheckpointConfig
  /** Retain verified small readText results. Defaults to false; other read methods are unchanged. */
  readCache?: boolean
  /** Retained text budget, charged at two bytes per UTF-16 code unit. Defaults to 64 MiB. */
  readCacheMaxBytes?: number
  /** Largest raw file eligible for readText retention. Defaults to 2 MiB. */
  readCacheMaxFileBytes?: number
  /** Maximum retained files, including empty files. Defaults to 1024. */
  readCacheMaxEntries?: number
}

type ResolvedConfig = Omit<Required<Config>, 'checkpoints'> & { checkpoints: ResolvedCheckpointConfig }
const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_READ_CACHE_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_READ_CACHE_MAX_FILE_BYTES = 2 * 1024 * 1024
const DEFAULT_READ_CACHE_MAX_ENTRIES = 1024
const MAX_DIFF_BASIS_BYTES = Math.min(
  bufferConstants.MAX_LENGTH,
  bufferConstants.MAX_STRING_LENGTH,
)

/**
 * The host-filesystem backend. Reads resolve relative paths from {@link Config.cwd}
 * (a resolution default, NOT a containment boundary — see the filesystem
 * capability-seam Agent Note); enforce
 * containment with a stricter backend or a `tools/execute` permission plugin.
 */
export class LocalFileSystem extends FileSystem {
  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    signal.throwIfAborted()
    const path = resolve(this.processPath(target))
    const directory = (await this.stat(target, signal))?.type === 'directory'
    signal.throwIfAborted()
    const root = directory ? path : dirname(path)
    const watcher = watch(root, {
      ignoreInitial: true, depth: 0,
      ignored: entry => !directory && resolve(entry) !== root && resolve(entry) !== path,
    })
    watcher.on('all', (_event, entry) => {
      if (directory || resolve(entry) === path) changed()
    })
    watcher.on('error', (error) => { changed(error instanceof Error ? error : new Error(String(error))) })
    try {
      await once(watcher, 'ready', { signal })
      return () => watcher.close()
    } catch (error) {
      await watcher.close()
      throw error
    }
  }

  static Config: z<Config> = z.object({
    metadataEnabled: z.boolean().default(false),
    metadataMaxBytes: z.number().default(65536),
    metadataMaxFileBytes: z.number().default(16 * 1024 * 1024),
    metadataMaxStreams: z.number().default(128),
    cwd: z.string().default(process.cwd()),
    diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES),
    checkpoints: z.object({
      enabled: z.boolean().default(false),
      maxFileBytes: z.number().default(16 * 1024 * 1024),
      maxTotalBytes: z.number().default(64 * 1024 * 1024),
      maxFiles: z.number().default(64),
      maxCheckpoints: z.number().default(8),
      ttlMs: z.number().default(30 * 60 * 1000),
    }).default({}),
    readCache: z.boolean().default(false),
    readCacheMaxBytes: z.number().default(DEFAULT_READ_CACHE_MAX_BYTES),
    readCacheMaxFileBytes: z.number().default(DEFAULT_READ_CACHE_MAX_FILE_BYTES),
    readCacheMaxEntries: z.number().default(DEFAULT_READ_CACHE_MAX_ENTRIES),
  })

  /** Validated config (schemastery applied the defaults before construction). */
  readonly config: ResolvedConfig
  /** Test hook forwarded to fsio for atomic-publication boundaries. */
  internals: FsIoInternals = {}
  /** Native and deterministic boundaries used by checkpoint tests and recorded fixtures. */
  checkpointInternals: CheckpointInternals = {}
  /** Native-boundary overrides for cross-platform metadata verification; never populated by configuration. */
  metadataInternals: { platform?: NodeJS.Platform; backend?: WindowsMetadataBackend } = {}
  private readonly checkpointStore: CheckpointStore
  private readonly metadataBackend: WindowsMetadataBackend = createWindowsMetadataBackend()
  /** Per-targetKey tail promise: serializes mutating ops so the read→guard→write
   * window can't interleave, making concurrent writes/edits deterministically
   * ordered (one wins, the rest see the new version and reject as stale). */
  private locks = new Map<string, Promise<unknown>>()
  private readonly readCache?: ReadTextCache

  constructor(ctx: Context, config: Config) {
    super(ctx)
    const resolved = { ...config, checkpoints: resolveCheckpointConfig(config.checkpoints),
      metadataEnabled: config.metadataEnabled ?? false, metadataMaxBytes: config.metadataMaxBytes ?? 65536,
      metadataMaxFileBytes: config.metadataMaxFileBytes ?? 16 * 1024 * 1024, metadataMaxStreams: config.metadataMaxStreams ?? 128,
      readCache: config.readCache ?? false,
      readCacheMaxBytes: config.readCacheMaxBytes ?? DEFAULT_READ_CACHE_MAX_BYTES,
      readCacheMaxFileBytes: config.readCacheMaxFileBytes ?? DEFAULT_READ_CACHE_MAX_FILE_BYTES,
      readCacheMaxEntries: config.readCacheMaxEntries ?? DEFAULT_READ_CACHE_MAX_ENTRIES,
    } as ResolvedConfig
    if (!Number.isSafeInteger(resolved.diffBasisMaxBytes)
      || resolved.diffBasisMaxBytes <= 0
      || resolved.diffBasisMaxBytes > MAX_DIFF_BASIS_BYTES) {
      throw new Error(`fs-local: diffBasisMaxBytes must be a positive safe integer no greater than ${MAX_DIFF_BASIS_BYTES}`)
    }
    for (const field of ['readCacheMaxBytes', 'readCacheMaxFileBytes', 'readCacheMaxEntries'] as const) {
      if (!Number.isSafeInteger(resolved[field]) || resolved[field] <= 0) {
        throw new Error(`fs-local: ${field} must be a positive safe integer`)
      }
    }
    this.config = resolved
    for (const field of ['metadataMaxBytes', 'metadataMaxFileBytes', 'metadataMaxStreams'] as const) {
      if (!Number.isSafeInteger(resolved[field]) || resolved[field] <= 0) throw new Error(`fs-local: ${field} must be a positive safe integer`)
    }
    if (resolved.metadataMaxBytes > MAX_DIFF_BASIS_BYTES) throw new Error('fs-local: metadataMaxBytes exceeds the safe allocation limit')
    this.checkpointStore = new CheckpointStore(resolved.checkpoints, () => this.checkpointInternals)
    ctx.effect(() => () => this.checkpointStore.dispose())
    if (resolved.readCache) {
      const cache = new ReadTextCache({
        maxBytes: resolved.readCacheMaxBytes,
        maxFileBytes: resolved.readCacheMaxFileBytes,
        maxEntries: resolved.readCacheMaxEntries,
      })
      this.readCache = cache
      ctx.effect(() => () => { cache.dispose() })
    }
  }

  override get supportsCheckpoints(): boolean {
    return this.config.checkpoints.enabled
  }

  override get supportsCompanionMetadata(): boolean {
    return this.config.metadataEnabled && (this.metadataInternals.platform ?? process.platform) === 'win32'
  }

  override readCompanionMetadata(target: FsTarget, signal?: AbortSignal): Promise<FsCompanionMetadataRead> {
    return this.withLocks([target.targetKey], async () => {
      if (!this.supportsCompanionMetadata) throw new FsError('NTFS companion metadata is not enabled on this host', 'FS_METADATA_UNAVAILABLE')
      if (signal?.aborted) throw new FsError('companion metadata read aborted', 'FS_ABORTED')
      const info = await this.requireFile(target, undefined, 'read companion metadata from')
      return (this.metadataInternals.backend ?? this.metadataBackend).read(target.targetKey, info.version, this.metadataLimits(), signal)
    })
  }

  override writeCompanionMetadata(target: FsTarget, metadata: FsCompanionMetadata | null,
    expected?: { version: FsVersion }, signal?: AbortSignal): Promise<{ version: FsVersion }> {
    return this.withWriteLocks([target.targetKey], async () => {
      if (!this.supportsCompanionMetadata) throw new FsError('NTFS companion metadata is not enabled on this host', 'FS_METADATA_UNAVAILABLE')
      if (signal?.aborted) throw new FsError('companion metadata write aborted', 'FS_ABORTED')
      const info = await this.requireFile(target, expected, 'write companion metadata to')
      await (this.metadataInternals.backend ?? this.metadataBackend)
        .write(target.targetKey, info.version, metadata, this.metadataLimits(), signal)
      return { version: this.versionAfterWrite(await probe(target.targetKey), target) }
    })
  }

  private metadataLimits(): { maxBytes: number; maxFileBytes: number; maxStreams: number } {
    return { maxBytes: this.config.metadataMaxBytes,
      maxFileBytes: this.config.metadataMaxFileBytes, maxStreams: this.config.metadataMaxStreams }
  }

  override captureChanges<T>(owner: object, action: () => Promise<T>): Promise<{ value: T; checkpoint?: FsCheckpointSummary }> {
    return this.checkpointStore.capture(owner, action)
  }

  override listCheckpoints(owner: object): Promise<FsCheckpointSummary[]> {
    return this.checkpointStore.list(owner)
  }

  override rollbackCheckpoint(owner: object, id: FsCheckpointId, signal?: AbortSignal,
    sandboxPolicy?: Parameters<FileSystem['rollbackCheckpoint']>[3]): Promise<FsCheckpointRollbackReport> {
    return this.checkpointStore.rollback(owner, id,
      (targets, action) => this.withWriteLocks(targets.map(target => target.targetKey), action),
      targets => this.authorizeCheckpointRestore(targets, sandboxPolicy), signal)
  }

  /**
   * Reauthorize restoration immediately before the checkpoint's target locks are acquired.
   * @param targets - exact original targets retained by the checkpoint.
   * @param sandboxPolicy - current restore call's policy; the bare provider does not confine it.
   */
  protected authorizeCheckpointRestore(targets: readonly FsTarget[], sandboxPolicy: Parameters<FileSystem['rollbackCheckpoint']>[3]): Promise<void> {
    void targets
    void sandboxPolicy
    return Promise.resolve()
  }

  private withMutation<T>(targets: readonly FsTarget[],
    action: (captured: readonly (FsVersion | undefined)[] | undefined) => Promise<T>,
    published: (value: T, before: readonly (FsVersion | undefined)[]) => readonly (FsVersion | undefined)[],
    signal?: AbortSignal): Promise<T> {
    return this.checkpointStore.mutation(targets,
      run => this.withWriteLocks(targets.map(target => target.targetKey), run), action, published, signal)
  }

  private withWriteLocks<T>(keys: FsTargetKey[], op: () => Promise<T>): Promise<T> {
    const cache = this.readCache
    if (cache === undefined) return this.withLocks(keys, op)
    return this.withLocks(keys, async () => {
      cache.invalidate(keys)
      try {
        return await op()
      } finally {
        cache.invalidate(keys)
      }
    })
  }

  /** Acquire distinct keys in lexical order and release inner locks before outer locks. */
  private withLocks<T>(keys: FsTargetKey[], op: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return op()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
    const local = await resolveLocalTarget(opts?.cwd ?? this.config.cwd, expandHomePrefix(path))
    if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
    return { targetKey: local.targetKey, displayPath: local.displayPath }
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return isAbsolute(hostPath) ? resolve(hostPath) : undefined
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.processPath(target)).href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const path = relative(this.processPath(parent), this.processPath(child))
    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
    const info = await probe(target.targetKey)
    if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
    if (!info) return undefined
    return { version: info.version, type: info.type, size: info.size }
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    if (signal?.aborted) throw new FsError('lstat aborted', 'FS_ABORTED')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const cwd = opts?.cwd ?? this.config.cwd
    const info = await probeNoFollow(localDisplayPath(cwd, expandHomePrefix(path)))
    if (signal?.aborted) throw new FsError('lstat aborted', 'FS_ABORTED')
    if (!info) return undefined
    return { version: info.version, type: info.type, size: info.size }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return readWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal, this.readCache, this.internals)
  }

  override streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return Promise.resolve(streamWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal))
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return readWholeBytes({ displayPath: target.displayPath, targetKey: target.targetKey }, signal, maxBytes, this.internals)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    return readByteWindow({ displayPath: target.displayPath, targetKey: target.targetKey }, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const entries = await listDirectory({ displayPath: target.displayPath, targetKey: target.targetKey }, signal)
    return entries.map(entry => ({
      name: entry.name,
      type: entry.type,
      target: { targetKey: entry.target.targetKey, displayPath: entry.target.displayPath },
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      ...(entry.size !== undefined ? { size: entry.size } : {}),
    }))
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    return this.withMutation([target], async (captured) => {
      const existing = await this.writeTarget(target, expected, captured)

      // Capture an optional contextual-diff basis before the write. The bounded
      // reader checks the opened file itself, so an external replacement after
      // `probe()` cannot turn this best-effort presentation read into an
      // unbounded allocation. Either side at/above the configured limit yields
      // `before: null`; consumers retain their whole-file fallback.
      const diffable = existing !== null
        && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
      const before = diffable
        ? await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal)
        : null
      await writeFileAtomic(target.targetKey, content, existing?.mode, signal, this.internals,
        { displayPath: target.displayPath, createIfAbsent: expected?.kind === 'createIfAbsent' || (captured !== undefined && captured[0] === undefined) })
      const after = await probe(target.targetKey)
      return {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(after, target),
        before,
        // LF-normalized to share the diff basis with `before` (also LF): a CRLF
        // overwrite must not read as every line changed. Line-ending restoration
        // is a storage detail the applied-hunk diff ignores.
        after: normalizeLineEndings(content),
      }
    }, result => [result.version], signal)
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteBytesOutcome> {
    return this.withMutation([target], async (captured) => {
      const existing = await this.writeTarget(target, expected, captured)
      await writeFileAtomic(target.targetKey, data, existing?.mode, signal, this.internals,
        { displayPath: target.displayPath, createIfAbsent: expected?.kind === 'createIfAbsent' || (captured !== undefined && captured[0] === undefined) })
      const after = await probe(target.targetKey)
      return {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(after, target),
      }
    }, result => [result.version], signal)
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withMutation([target], async (captured) => {
      const existing = await probe(target.targetKey)
      this.checkCapturedVersion(target, existing, captured)
      // Stale guard before literal matching: an edit based on an old read reports
      // FS_STALE_VERSION, not FS_EDIT_NOT_FOUND/FS_AMBIGUOUS_EDIT against newer content.
      // Missing targets use the same stale code on guarded and unconditional edit paths.
      if (!existing) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      if (existing.type !== 'file') throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      // expected === undefined: unconditional edit of the current content — no
      // version guard. Still inside the per-target lock, so the read→match→write
      // window is serialized and atomic.
      if (expected && existing.version !== expected.version) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }

      const original = await readForEdit(target.targetKey, target.displayPath, signal)
      const edited = applyLiteralEdit(original.content, edit.oldString, edit.newString, edit.replaceAll, target.displayPath)
      const content = restoreLineEndings(edited.content, original.lineEndings)
      await writeFileAtomic(target.targetKey, content, existing.mode, signal, this.internals, { displayPath: target.displayPath })

      const after = await probe(target.targetKey)
      return {
        version: this.versionAfterWrite(after, target),
        // The LF-normalized before/after text (the applied-hunk diff basis);
        // line-ending restoration is a storage detail the diff ignores.
        before: original.content,
        after: edited.content,
      }
    }, result => [result.version], signal)
  }

  override async patchText(
    target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withMutation([target], async (captured) => {
      const existing = await this.requireFile(target, expected, 'patch', captured)
      const original = await readForEdit(target.targetKey, target.displayPath, signal)
      const after = this.patchContent(target, original.content, hunks)
      await writeFileAtomic(target.targetKey, restoreLineEndings(after, original.lineEndings), existing.mode, signal, this.internals,
        { displayPath: target.displayPath })
      return { version: this.versionAfterWrite(await probe(target.targetKey), target), before: original.content, after }
    }, result => [result.version], signal)
  }

  override async deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsDeleteOutcome> {
    return this.withMutation([target], async (captured) => {
      await this.requireFile(target, expected, 'delete', captured)
      const before = await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal)
      await this.internals.inspectBeforeMutation?.(target)
      if (signal?.aborted) throw new FsError('delete aborted', 'FS_ABORTED')
      await removeFile(target.targetKey, target.displayPath, this.internals)
      return { before }
    }, () => [undefined], signal)
  }

  override async moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal,
  ): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    return this.withMutation([source, destination], async (captured) => {
      const sourceInfo = await this.requireFile(source, options.expectedSource, 'move', captured)
      const existing = await this.writeTarget(destination, options.expectedDestination, captured, 1)
      const original = await readForEdit(source.targetKey, source.displayPath, signal)
      const after = options.hunks === undefined ? original.content : this.patchContent(source, original.content, options.hunks)
      const content = restoreLineEndings(after, original.lineEndings)
      const before = existing && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
        ? await readTextForDiff(destination.targetKey, this.config.diffBasisMaxBytes, signal) : null
      await this.internals.inspectBeforeMutation?.(source)
      if (signal?.aborted) throw new FsError('move aborted', 'FS_ABORTED')
      // After this checkpoint, complete both effects and report them even if cancellation arrives.
      await writeFileAtomic(destination.targetKey, content, sourceInfo.mode, undefined, this.internals, {
        displayPath: destination.displayPath,
        createIfAbsent: options.expectedDestination?.kind === 'createIfAbsent' || (captured !== undefined && captured[1] === undefined),
        existingDestination: existing !== null,
      })
      const outcome: FsWriteOutcome = {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(await probe(destination.targetKey), destination), before, after,
      }
      const sourceBefore = Buffer.byteLength(original.content, 'utf8') < this.config.diffBasisMaxBytes ? original.content : null
      try {
        await removeFile(source.targetKey, source.displayPath, this.internals)
      } catch (error) {
        // removeFile maps I/O failures; unexpected defects must still reject.
        if (!(error instanceof FsError)) throw error
        return { sourceBefore, destination: outcome, sourceDeleted: false, sourceFailure: { code: error.code, message: error.message } }
      }
      return { sourceBefore, destination: outcome, sourceDeleted: true }
    }, (result, before) => [result.sourceDeleted ? undefined : before[0], result.destination.version], signal)
  }

  private checkCapturedVersion(target: FsTarget, existing: PathInfo | null,
    captured: readonly (FsVersion | undefined)[] | undefined, index = 0): void {
    if (captured !== undefined && existing?.version !== captured[index]) {
      throw new FsError(`cannot modify "${target.displayPath}": file changed after its checkpoint was captured`, 'FS_CHECKPOINT_CONFLICT')
    }
  }

  private async writeTarget(target: FsTarget, expected?: FsWriteIntent,
    captured?: readonly (FsVersion | undefined)[], index = 0): Promise<PathInfo | null> {
    const existing = await probe(target.targetKey)
    this.checkCapturedVersion(target, existing, captured, index)
    if (existing && existing.type !== 'file') {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }

    if (expected?.kind === 'replaceIfVersion') {
      // Stale guard: the file must still exist at the version the owner observed.
      if (!existing) throw new FsError(`cannot write "${target.displayPath}": file no longer exists`, 'FS_STALE_VERSION')
      if (existing.version !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
    } else if (expected?.kind === 'createIfAbsent' && existing) {
      // createIfAbsent onto an existing file: a blind overwrite — require a read first.
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    // No expectation means an unconditional but still atomic write.

    return existing
  }

  private async requireFile(target: FsTarget, expected: { version: FsVersion } | undefined,
    verb: string, captured?: readonly (FsVersion | undefined)[]): Promise<PathInfo> {
    const existing = await probe(target.targetKey)
    this.checkCapturedVersion(target, existing, captured)
    if (!existing) throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    if (existing.type !== 'file') throw new FsError(`cannot ${verb} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    if (expected && existing.version !== expected.version) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    return existing
  }

  private patchContent(target: FsTarget, before: string, hunks: readonly PatchHunk[]): string {
    const result = applyHunks(before, hunks)
    if (!result.ok) {
      throw new FsError(`cannot patch "${target.displayPath}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match`, 'FS_PATCH_MISMATCH')
    }
    return result.after
  }

  /* v8 ignore next 5 -- the post-write probe finding the file absent requires a
   * concurrent unlink between rename and stat; fall back to a sentinel version. */
  private versionAfterWrite(after: { version: FsVersion } | null, target: FsTarget): FsVersion {
    if (after) return after.version
    return brandString<FsVersion>(`missing:${target.targetKey}`)
  }
}

export default LocalFileSystem
