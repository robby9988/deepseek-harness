/** Own one SQLite worker, request acknowledgements, cancellation and graceful shutdown. @module */
import { Worker } from 'node:worker_threads'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Config } from './index.ts'
import { decodeWorkerError, encodeWorkerError } from './worker-errors.ts'
import { sqliteWorkerEntry } from './worker-entry.ts'
import { workerOutputSchema, workerResults } from './worker-protocol.ts'
import type { WorkerInput, WorkerOperation, WorkerOutput, WorkerResult } from './worker-protocol.ts'

interface PendingRequest {
  settle(message: Extract<WorkerOutput, { kind: 'result' | 'error' | 'cancelled' }>): void
  reject(error: Error): void
}

interface WorkerLifetime {
  readonly worker: Worker
  readonly exited: Promise<number>
  stopped: boolean
  shutdownError?: Error
}

/** Private transport for the worker-backed persistence service. */
export class SqliteWorkerClient {
  private lifetime: WorkerLifetime | undefined
  private sequence = 0
  private readonly pending = new Map<number, PendingRequest>()
  private failure: Error | undefined
  private closing: Promise<void> | undefined

  constructor(private readonly config: Config,
    private readonly log: (message: Extract<WorkerOutput, { kind: 'log' }>) => void,
    private readonly reportFailure: (error: Error) => void) {}

  private start(): WorkerLifetime {
    if (this.lifetime !== undefined) return this.lifetime
    const entry = sqliteWorkerEntry(import.meta.url)
    const worker = new Worker(entry, { workerData: { kind: 'storage', config: this.config }, execArgv: [] })
    const exited = Promise.withResolvers<number>()
    const lifetime: WorkerLifetime = { worker, exited: exited.promise, stopped: false }
    this.lifetime = lifetime
    worker.on('message', (raw: unknown) => {
      try { this.receive(raw, lifetime) }
      catch (error: unknown) {
        this.fail(error)
      }
    })
    worker.once('error', (error: Error) => { this.fail(error) })
    worker.once('exit', (code) => {
      if (!lifetime.stopped || code !== 0) this.fail(new Error(`SQLite worker exited unexpectedly (exit ${code})`))
      exited.resolve(code)
    })
    return lifetime
  }

  private receive(raw: unknown, lifetime: WorkerLifetime): void {
    const message = workerOutputSchema.parse(raw)
    switch (message.kind) {
      case 'result':
      case 'cancelled':
      case 'error': {
        const pending = this.pending.get(message.sequence)
        if (pending === undefined) throw new Error('SQLite worker replied to an unknown request')
        this.pending.delete(message.sequence)
        pending.settle(message)
        return
      }
      case 'log':
        this.log(message)
        return
      case 'stopped':
        if (this.closing === undefined || this.pending.size !== 0) throw new Error('SQLite worker stopped before pending work settled')
        lifetime.stopped = true
        if (message.error !== undefined) lifetime.shutdownError = decodeWorkerError(message.error)
    }
  }

  private fail(cause: unknown): Error {
    if (this.failure !== undefined) return this.failure
    this.failure = new HarnessError(
      'SQLite worker stopped before storage completion was confirmed; pending writes may have committed. Restart the Host and reopen the Session before retrying',
      'SESSION_STORAGE_UNKNOWN', { cause },
    )
    for (const pending of this.pending.values()) pending.reject(this.failure)
    this.pending.clear()
    this.reportFailure(this.failure)
    void this.lifetime?.worker.terminate().catch((error: unknown) => {
      this.reportFailure(new HarnessError(
        'SQLite worker termination failed; restart the Host before reopening Sessions', 'SESSION_STORAGE_UNKNOWN', { cause: error }))
    })
    return this.failure
  }

  /**
   * Submit a typed operation and settle only after the worker confirms its outcome.
   * Cancellation stops unstarted work; an admitted write is never abandoned before its acknowledgement.
   * @param operation - logical storage operation.
   * @param signal - optional caller cancellation.
   * @returns the validated operation result.
   */
  request<O extends WorkerOperation>(operation: O, signal?: AbortSignal): Promise<WorkerResult<O['method']>> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (this.closing !== undefined) return Promise.reject(new HarnessError('SQLite persistence is closing', 'SESSION_STORAGE_CLOSED'))
    try { signal?.throwIfAborted() } catch (error: unknown) {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller's exact AbortSignal reason.
      return Promise.reject(error)
    }
    const sequence = ++this.sequence
    const cancellation = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const state = new Int32Array(cancellation)
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        Atomics.store(state, 0, 1)
        const message: WorkerInput = { kind: 'cancel', sequence, error: encodeWorkerError(signal?.reason) }
        this.lifetime?.worker.postMessage(message)
      }
      const finish = (): void => { signal?.removeEventListener('abort', abort) }
      this.pending.set(sequence, {
        settle: (message) => {
          finish()
          if (message.kind === 'cancelled') {
            if (!signal?.aborted) {
              reject(this.fail(new Error('SQLite worker reported cancellation without caller cancellation')))
            } else {
              // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller's exact AbortSignal reason.
              reject(signal.reason)
            }
          } else if (message.kind === 'error') reject(decodeWorkerError(message.error))
          else {
            try { resolve(workerResults[operation.method].parse(message.value) as WorkerResult<O['method']>) }
            catch (error: unknown) {
              reject(this.fail(error))
            }
          }
        },
        reject: (error) => { finish(); reject(error) },
      })
      try {
        const { worker } = this.start()
        signal?.addEventListener('abort', abort, { once: true })
        const message: WorkerInput = { kind: 'request', sequence, operation, cancellation }
        worker.postMessage(message)
      } catch (error: unknown) {
        finish()
        this.fail(error)
      }
    })
  }

  /** Stop lease-waiting imports while Host-owned live admissions finish reaching the worker. */
  async stopImports(): Promise<void> {
    if (this.lifetime === undefined || this.failure !== undefined || this.closing !== undefined) return
    await this.request({ method: 'stop-imports' })
  }

  /** Drain already sent requests, close storage and await worker exit. @returns quiescent shutdown. */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      const lifetime = this.lifetime
      if (lifetime === undefined) {
        if (this.failure !== undefined) throw this.failure
        return
      }
      if (this.failure === undefined) {
        const message: WorkerInput = { kind: 'shutdown' }
        lifetime.worker.postMessage(message)
      }
      await lifetime.exited
      if (this.failure !== undefined) throw this.failure
      if (lifetime.shutdownError !== undefined) throw lifetime.shutdownError
    })()
  }
}
