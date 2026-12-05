/** Host-side Session API; SQLite and its native leases belong to the storage worker. @module */
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionPersistence, SessionHandleClosedError, SessionReadOnlyError, materializeAppendBatch, materializeCreateHeader,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess, SessionHandle, SessionHandleAppendOptions, SessionHandleFlushOptions, SessionHandleReadOptions,
  SessionPersistenceCreateOptions, SessionPersistenceOpenOptions, SessionPersistenceStatOptions, SessionPersistenceListOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Config } from './index.ts'
import { SqliteWorkerClient } from './worker-client.ts'
import type { WorkerHandle } from './worker-protocol.ts'
import type { SessionStorageCompaction } from './vacuum.ts'
import { LiveWriteBuffer } from './buffer.ts'
import { LiveAdmissionBudget } from './live-admission.ts'

function throwFailures(failures: readonly unknown[], message: string): void {
  const unique = [...new Set(failures)]
  if (unique.length === 1) throw unique[0]
  if (unique.length > 1) throw new AggregateError(unique, message)
}

/** Session persistence facade with one isolated SQLite runtime per provider. */
export class WorkerSessionPersistence extends SessionPersistence {
  private readonly client: SqliteWorkerClient
  private readonly writers = new Map<SessionId, WorkerSessionHandle>()
  private readonly handles = new Set<WorkerSessionHandle>()
  private closing: Promise<void> | undefined
  private admissionClosed = false
  private readonly admission = new LiveAdmissionBudget()

  constructor(ctx: Context, owner: Context, config: Config) {
    super(ctx)
    this.client = new SqliteWorkerClient(Object.assign({}, config, { root: resolve(config.root) }),
      (message) => { owner.logger(message.name)[message.level](message.text) },
      (error) => { owner.logger.error(error) })
    owner.effect(() => () => {
      this.closing ??= this.dispose()
      return this.closing
    })
    owner.on('session/event', (session, event) => {
      const handle = this.writers.get(session.id)
      if (handle !== undefined) void handle.receive(event).catch((error: unknown) => {
        owner.logger.error(`SQLite persistence failed for ${session.id}: ${String(error)}`)
      })
    })
    owner.on('session/flush', session => this.writers.get(session.id)?.flush())
    owner.on('session/disposed', (session) => {
      const handle = this.writers.get(session.id)
      if (handle !== undefined) void handle.close().catch((error: unknown) => {
        owner.logger.error(`SQLite handle close failed for ${session.id}: ${String(error)}`)
      })
    })
  }

  private async dispose(): Promise<void> {
    const failures: unknown[] = []
    try { await this.client.stopImports() }
    catch (error: unknown) { failures.push(error) }
    const failed = new Set<WorkerSessionHandle>()
    do {
      await Promise.all([...this.handles].filter(handle => !failed.has(handle)).map(async (handle) => {
        try { await handle.drainAdmission() }
        catch (error: unknown) { failed.add(handle); failures.push(error) }
      }))
    } while ([...this.handles].some(handle => !failed.has(handle) && handle.hasPendingAdmission))
    this.admissionClosed = true
    try { await this.client.close() }
    catch (error: unknown) { failures.push(error) }
    finally {
      for (const handle of this.handles) handle.closedByProvider()
      this.handles.clear()
      this.writers.clear()
    }
    if (this.admission.failure !== undefined) failures.push(this.admission.failure)
    throwFailures(failures, 'SQLite worker disposal failed')
  }

  private async accept(description: WorkerHandle, signal?: AbortSignal): Promise<SessionHandle> {
    const handle = new WorkerSessionHandle(description, this.client, this.admission, () => this.closing, () => this.admissionClosed,
      (error) => { this.ctx.logger.error(`SQLite live event admission failed for ${description.header.id}: ${String(error)}`) },
      () => {
        this.handles.delete(handle)
        if (this.writers.get(handle.id) === handle) this.writers.delete(handle.id)
      })
    this.handles.add(handle)
    if (handle.access === 'write') this.writers.set(handle.id, handle)
    if (this.closing !== undefined || signal?.aborted || this.admission.failure !== undefined) {
      await handle.close()
      signal?.throwIfAborted()
      throw new HarnessError('SQLite persistence is closing', 'SESSION_STORAGE_CLOSED')
    }
    return handle
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    if (this.admission.failure !== undefined) throw this.admission.failure
    const request = { method: 'create' as const, header: materializeCreateHeader(header),
      ...options?.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount },
      ...options?.parentSource === undefined ? {} : { parentSource: {
        ...options.parentSource, events: materializeAppendBatch(options.parentSource.events),
      } },
    }
    if (options?.parentSource !== undefined) await this.writers.get(options.parentSource.sessionId)?.drainAdmission()
    const description = await this.client.request(request, options?.signal)
    return this.accept(description, options?.signal)
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    if (this.admission.failure !== undefined) throw this.admission.failure
    return this.accept(await this.client.request({ method: 'open', id, access }, options?.signal), options?.signal)
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions) {
    const result = await this.client.request({ method: 'stat', id }, options?.signal)
    options?.signal?.throwIfAborted()
    return result
  }

  async list(options?: SessionPersistenceListOptions) {
    const result = await this.client.request({ method: 'list' }, options?.signal)
    options?.signal?.throwIfAborted()
    return result
  }

  async flush(): Promise<void> {
    const results = await Promise.allSettled([...this.writers.values()].map(handle => handle.closeCompletion ?? handle.flush()))
    const failures: unknown[] = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason)
    try { await this.client.request({ method: 'flush' }) }
    catch (error: unknown) { failures.push(error) }
    if (this.admission.failure !== undefined) failures.push(this.admission.failure)
    throwFailures(failures, 'SQLite admission and flush failed')
  }

  /**
   * Reclaim SQLite pages in the worker.
   * @returns measured disk bytes and checkpoint status.
   * @internal
   */
  compactStorage(): Promise<SessionStorageCompaction> { return this.client.request({ method: 'compact' }) }
}

/** Host-owned reference to one worker handle; close joins its final durability drain. */
class WorkerSessionHandle implements SessionHandle {
  private closing: Promise<void> | undefined
  private disposed = false
  private liveClosed = false
  private admissionFailure: Error | undefined
  private readonly live: LiveWriteBuffer
  readonly header: SessionHeader
  readonly access: SessionAccess
  readonly inheritedEventCount: SessionHandle['inheritedEventCount']

  constructor(private readonly description: WorkerHandle, private readonly client: SqliteWorkerClient,
    private readonly admission: LiveAdmissionBudget,
    private readonly providerClosing: () => Promise<void> | undefined, private readonly providerAdmissionClosed: () => boolean,
    private readonly reportAdmission: (error: unknown) => void, private readonly release: () => void) {
    this.header = description.header
    this.access = description.access
    this.inheritedEventCount = description.inheritedEventCount
    this.live = new LiveWriteBuffer({
      delayMs: 0, maxEvents: 256, enqueue: operation => operation(),
      persist: async (events) => {
        await this.client.request({ method: 'receive', handle: this.description.handle, events })
        this.admission.acknowledge(events)
      },
      retry: (error) => {
        this.admissionFailure = error instanceof Error ? error : new Error(String(error))
        return true
      },
      canSchedule: () => this.admissionFailure === undefined && this.closing === undefined && !this.liveClosed,
    })
  }

  get id(): SessionId { return this.header.id }

  /** An in-progress close already owns this handle's final durability checkpoint. */
  get closeCompletion(): Promise<void> | undefined { return this.closing }

  private check(operation: string, checkAdmission = true): void {
    if (this.closing !== undefined || this.disposed) throw new SessionHandleClosedError(this.id, operation)
    if (checkAdmission) this.checkAdmission()
  }

  private checkAdmission(): void {
    if (this.admissionFailure !== undefined) throw this.admissionFailure
    if (this.admission.failure !== undefined) throw this.admission.failure
  }

  closedByProvider(): void {
    this.disposed = true
    this.closing ??= this.providerClosing()
  }

  /** Whether Host snapshots still await worker admission. */
  get hasPendingAdmission(): boolean { return this.live.length > 0 || this.live.active }

  /** Forward retained live snapshots in order, with at most one transport batch in flight per handle. */
  async drainAdmission(): Promise<void> {
    while (this.hasPendingAdmission) await this.live.drain()
    if (this.admissionFailure !== undefined) throw this.admissionFailure
  }

  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: SessionHandleReadOptions) {
    this.check('read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new RangeError('read offset and length must be non-negative safe integers')
    }
    await this.drainAdmission()
    const result = await this.client.request({ method: 'read', handle: this.description.handle, offset, length }, options?.signal)
    options?.signal?.throwIfAborted()
    return result
  }

  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.check('append')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (events.length === 0) return
    options?.signal?.throwIfAborted()
    const batch = materializeAppendBatch(events)
    await this.drainAdmission()
    await this.client.request({ method: 'append', handle: this.description.handle, events: batch }, options?.signal)
  }

  /** Retain live snapshots locally; worker admission batches preserve the existing durability buffer. */
  // oxlint-disable-next-line typescript/require-await -- Admit synchronously while keeping observer failures as promise rejections.
  async receive(event: SessionEvent): Promise<void> {
    if (this.disposed || this.liveClosed || this.providerAdmissionClosed()) throw new SessionHandleClosedError(this.id, 'receive')
    this.checkAdmission()
    try {
      const batch = materializeAppendBatch([event])
      for (const copy of batch) this.admission.admit(copy, Buffer.byteLength(JSON.stringify(copy)))
      this.live.append(batch, this.reportAdmission)
    }
    catch (error: unknown) {
      this.admissionFailure = this.admission.failure
        ?? new HarnessError('Session event admission failed', 'SESSION_STORAGE_FAILED', { cause: error })
      throw this.admissionFailure
    }
  }

  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.check('flush', false)
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
    options?.signal?.throwIfAborted()
    const failures: unknown[] = []
    try { await this.drainAdmission() }
    catch (error: unknown) { failures.push(error) }
    try { await this.client.request({ method: 'flush-handle', handle: this.description.handle }, options?.signal) }
    catch (error: unknown) { failures.push(error) }
    if (this.admission.failure !== undefined) failures.push(this.admission.failure)
    throwFailures(failures, `session "${this.id}": admission and flush failed`)
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    return this.closing = this.closeStorage().finally(() => {
      this.disposed = true
      this.release()
    })
  }

  private async closeStorage(): Promise<void> {
    const failures: unknown[] = []
    try {
      if (this.disposed) return
      if (this.providerClosing() === undefined) {
        do {
          await this.drainAdmission()
          if (this.providerClosing() !== undefined) break
          await this.client.request({ method: 'drain-handle', handle: this.description.handle })
        } while (this.hasPendingAdmission)
      }
    } catch (error: unknown) { failures.push(error) }
    this.liveClosed = true
    try {
      const closing = this.providerClosing()
      if (closing !== undefined) await closing
      else await this.client.request({ method: 'close-handle', handle: this.description.handle })
    } catch (error: unknown) { failures.push(error) }
    if (this.admission.failure !== undefined) failures.push(this.admission.failure)
    throwFailures(failures, `session "${this.id}": admission and close failed`)
  }

  [Symbol.asyncDispose](): Promise<void> { return this.close() }
}
