/** Worker runtime owning SQLite connections, Session handles and legacy imports. @module */
import { randomUUID } from 'node:crypto'
import type { MessagePort } from 'node:worker_threads'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { SqliteSessionPersistence } from './persistence.ts'
import { SqliteSessionHandle } from './sqlite.ts'
import { decodeWorkerError, encodeWorkerError } from './worker-errors.ts'
import { workerConfigSchema, workerInputSchema } from './worker-protocol.ts'
import type { WorkerHandle, WorkerHandleId, WorkerOperation, WorkerOutput } from './worker-protocol.ts'

/** Own the worker's storage resources and every operation admitted before shutdown. */
export class StorageWorker {
  private readonly context = new Context()
  private readonly handles = new Map<WorkerHandleId, SessionHandle>()
  private readonly operations = new Map<number, { readonly abort: AbortController; readonly done: Promise<void> }>()
  private stopping = false
  private provider!: SqliteSessionPersistence

  constructor(private readonly port: MessagePort, private readonly config: unknown) {}

  /** Initialize isolated storage before accepting messages on the owned port. */
  async start(): Promise<void> {
    const config = workerConfigSchema.parse(this.config)
    this.context.logger.exporter({ levels: { default: 3 }, export: (message) => {
      const args: readonly unknown[] = message.args
      this.send({ kind: 'log', level: message.type, name: message.name,
        text: args.map(value => value instanceof Error ? value.stack ?? value.message : String(value)).join(' ') })
    } })
    await this.context.plugin({ name: 'sqlite-worker-storage', apply: (ctx) => {
      const legacy = new JsonlSessionPersistence(ctx.isolate('sessionPersistence'), config)
      this.provider = new SqliteSessionPersistence(ctx, ctx, config, legacy)
    } })
    this.port.on('message', (raw: unknown) => { this.receive(raw) })
  }

  private send(message: WorkerOutput): void { this.port.postMessage(message) }

  private receive(raw: unknown): void {
    const message = workerInputSchema.parse(raw)
    switch (message.kind) {
      case 'cancel':
        this.operations.get(message.sequence)?.abort.abort(decodeWorkerError(message.error))
        return
      case 'shutdown':
        if (!this.stopping) {
          this.stopping = true
          void this.shutdown()
        }
        return
      case 'request': {
        if (this.stopping) {
          this.send({ kind: 'error', sequence: message.sequence,
            error: encodeWorkerError(new HarnessError('SQLite persistence is closing', 'SESSION_STORAGE_CLOSED')) })
          return
        }
        if (this.operations.has(message.sequence)) throw new Error('Duplicate SQLite worker request')
        const abort = new AbortController()
        const cancellation = new Int32Array(message.cancellation)
        const throwIfAborted = abort.signal.throwIfAborted.bind(abort.signal)
        // Keep a native signal for AbortSignal.any and timers. Storage's existing synchronous
        // checkpoints also observe cancellation while port messages wait behind SQLite work.
        abort.signal.throwIfAborted = () => {
          if (Atomics.load(cancellation, 0) !== 0) abort.abort()
          throwIfAborted()
        }
        const done = this.execute(message.operation, abort.signal).then(
          (value) => { this.send({ kind: 'result', sequence: message.sequence, value }) },
          (error: unknown) => {
            this.send(abort.signal.aborted && error === abort.signal.reason
              ? { kind: 'cancelled', sequence: message.sequence }
              : { kind: 'error', sequence: message.sequence, error: encodeWorkerError(error) })
          },
        ).finally(() => { this.operations.delete(message.sequence) })
        this.operations.set(message.sequence, { abort, done })
        return
      }
      default:
        assertNever(message)
    }
  }

  private retain(handle: SessionHandle): WorkerHandle {
    const id = brandString<WorkerHandleId>(randomUUID())
    this.handles.set(id, handle)
    return { handle: id, header: handle.header, access: handle.access, inheritedEventCount: handle.inheritedEventCount }
  }

  private handle(id: WorkerHandleId): SessionHandle {
    const handle = this.handles.get(id)
    if (handle === undefined) throw new HarnessError('SQLite worker handle is unavailable', 'SESSION_STORAGE_CLOSED')
    return handle
  }

  private async execute(operation: WorkerOperation, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    switch (operation.method) {
      case 'create':
        return this.retain(await this.provider.create(operation.header, { signal,
          ...operation.inheritedEventCount === undefined ? {} : { inheritedEventCount: operation.inheritedEventCount },
          ...operation.parentSource === undefined ? {} : { parentSource: operation.parentSource },
        }))
      case 'open': return this.retain(await this.provider.open(operation.id, operation.access, { signal }))
      case 'stat': return this.provider.stat(operation.id, { signal })
      case 'list': return this.provider.list({ signal })
      case 'flush': return this.provider.flush()
      case 'compact': return this.provider.compactStorage()
      case 'stop-imports': return this.provider.stopImports()
      case 'read': return this.handle(operation.handle).read(operation.offset, operation.length, { signal })
      case 'append': return this.handle(operation.handle).append(operation.events, { signal })
      case 'receive':
      case 'drain-handle': {
        const handle = this.handle(operation.handle)
        if (!(handle instanceof SqliteSessionHandle)) throw new Error('SQLite worker received a foreign Session handle')
        return operation.method === 'receive' ? handle.receiveBatch(operation.events) : handle.drainLive()
      }
      case 'flush-handle': return this.handle(operation.handle).flush({ signal })
      case 'close-handle': {
        const handle = this.handle(operation.handle)
        try { await handle.close() }
        finally { this.handles.delete(operation.handle) }
        return
      }
      default: return assertNever(operation)
    }
  }

  private async shutdown(): Promise<void> {
    const failures: unknown[] = []
    try {
      try { await this.provider.stopImports() }
      catch (error: unknown) { failures.push(error) }
      if (failures.length === 0) await Promise.allSettled([...this.operations.values()].map(operation => operation.done))
      try { await this.context.fiber.dispose() }
      catch (error: unknown) { failures.push(error) }
      await Promise.allSettled([...this.operations.values()].map(operation => operation.done))
    }
    finally {
      this.handles.clear()
      const failure = failures.length > 1 ? new AggregateError(failures, 'SQLite worker cleanup failed') : failures[0]
      this.send({ kind: 'stopped', ...failure === undefined ? {} : { error: encodeWorkerError(failure) } })
      this.port.close()
    }
  }
}
