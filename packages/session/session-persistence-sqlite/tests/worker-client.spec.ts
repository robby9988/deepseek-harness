/** Storage acknowledgements, corrupt transport replies and quiescent worker shutdown. @module */
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { SqliteWorkerClient } from '../src/worker-client.ts'
import { sqliteWorkerEntry } from '../src/worker-entry.ts'
import { encodeWorkerError } from '../src/worker-errors.ts'
import { workerInputSchema } from '../src/worker-protocol.ts'
import type { WorkerInput } from '../src/worker-protocol.ts'

interface FakeWorker {
  readonly entry: string | URL
  readonly options: unknown
  readonly postMessage: ReturnType<typeof vi.fn<(value: unknown) => void>>
  readonly terminate: ReturnType<typeof vi.fn<() => Promise<number>>>
  exited: boolean
  emit(event: string, value: unknown): boolean
}

const state = vi.hoisted(() => ({
  workers: [] as FakeWorker[], startError: undefined as Error | undefined, postError: undefined as Error | undefined,
}))

vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    Worker: class extends EventEmitter {
      readonly postMessage = vi.fn<(value: unknown) => void>(() => {
        if (state.postError !== undefined) throw state.postError
      })
      readonly terminate = vi.fn<() => Promise<number>>(async () => 0)
      exited = false

      constructor(readonly entry: string | URL, readonly options: unknown) {
        super()
        if (state.startError !== undefined) throw state.startError
        this.once('exit', () => { this.exited = true })
        state.workers.push(this)
      }
    },
  }
})

beforeEach(() => {
  state.workers.length = 0
  state.startError = undefined
  state.postError = undefined
})

function worker(): FakeWorker {
  const instance = state.workers[0]
  if (instance === undefined) throw new Error('Expected a started SQLite worker')
  return instance
}

function sent(index = 0): WorkerInput {
  return workerInputSchema.parse(worker().postMessage.mock.calls[index]?.[0])
}

function fixture() {
  const report = vi.fn<(error: Error) => void>()
  const log = vi.fn()
  const config = { root: '/test-owned-sqlite-worker', compression: 'none' as const, coldAfterDays: 0 }
  const client = new SqliteWorkerClient(config, log, report)
  onTestFinished(async () => {
    for (const instance of state.workers) {
      if (instance.exited) continue
      instance.emit('error', new Error('Unfinished test worker is being closed'))
      instance.emit('exit', 1)
    }
    await client.close().catch(() => {})
  })
  return { client, config, report, log }
}

async function finish(client: SqliteWorkerClient): Promise<void> {
  const closing = client.close()
  worker().emit('message', { kind: 'stopped' })
  worker().emit('exit', 0)
  await closing
}

it('starts one source worker lazily and correlates out-of-order acknowledgements', async () => {
  const { client, config, report, log } = fixture()
  await client.stopImports()
  expect(state.workers).toHaveLength(0)
  const first = client.request({ method: 'list' })
  const second = client.request({ method: 'stat', id: SessionId('absent') })
  expect(state.workers).toHaveLength(1)
  expect(worker().options).toEqual({ workerData: { kind: 'storage', config }, execArgv: [] })
  expect(worker().entry).toBeInstanceOf(URL)
  expect(String(worker().entry)).toMatch(/^data:text\/javascript,/)
  expect(decodeURIComponent(String(worker().entry))).toContain('worker.ts')
  expect(sent(0)).toMatchObject({ kind: 'request', sequence: 1, operation: { method: 'list' } })
  expect(sent(1)).toMatchObject({ kind: 'request', sequence: 2, operation: { method: 'stat', id: 'absent' } })
  worker().emit('message', { kind: 'result', sequence: 2, value: undefined })
  worker().emit('message', { kind: 'result', sequence: 1, value: [] })
  await expect(second).resolves.toBeUndefined()
  await expect(first).resolves.toEqual([])
  const record = { kind: 'log', level: 'warn', name: 'sqlite', text: 'checkpoint is busy' }
  worker().emit('message', record)
  expect(log).toHaveBeenCalledExactlyOnceWith(record)
  expect(report).not.toHaveBeenCalled()
  await finish(client)
})

it('recreates operation errors without poisoning later requests', async () => {
  const { client, report } = fixture()
  const opening = client.request({ method: 'open', id: SessionId('missing'), access: 'read' })
  const failed = expect(opening).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
  worker().emit('message', { kind: 'error', sequence: 1, error: encodeWorkerError(new SessionPersistenceNotFoundError(SessionId('missing'))) })
  await failed
  const next = client.request({ method: 'list' })
  worker().emit('message', { kind: 'result', sequence: 2, value: [] })
  await expect(next).resolves.toEqual([])
  expect(report).not.toHaveBeenCalled()
  await finish(client)
})

it('resolves the TypeScript worker relative to its owner and registers its source loader', () => {
  const owner = new URL('../source%20directory/worker-client.ts', import.meta.url)
  const entry = sqliteWorkerEntry(owner.href)
  expect(entry).toBeInstanceOf(URL)
  if (!(entry instanceof URL)) throw new Error('Expected a source-loader URL')
  expect(entry.protocol).toBe('data:')
  const loader = decodeURIComponent(entry.href)
  expect(loader).toContain(`import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}`)
  expect(loader).toContain(`register(); await import(${JSON.stringify(new URL('./worker.ts', owner).href)})`)
})

it.each(['worker-client.js', 'index.cjs'])('selects the adjacent bundled worker for %s', (filename) => {
  const owner = new URL(`../dist%20directory/${filename}`, import.meta.url)
  expect(sqliteWorkerEntry(owner.href)).toBe(fileURLToPath(new URL('./worker.cjs', owner)))
})

it('rejects pre-aborted work before starting a worker and closes an unused client idempotently', async () => {
  const { client } = fixture()
  const reason = new Error('caller already left')
  await expect(client.request({ method: 'list' }, AbortSignal.abort(reason))).rejects.toBe(reason)
  expect(state.workers).toHaveLength(0)
  const closing = client.close()
  expect(client.close()).toBe(closing)
  await closing
  await expect(client.request({ method: 'list' })).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  await client.stopImports()
  expect(state.workers).toHaveLength(0)
})

it.each(['result', 'cancelled'] as const)('waits for a %s acknowledgement after caller cancellation', async (kind) => {
  const { client, report } = fixture()
  const controller = new AbortController()
  const reason = new Error('caller cancelled queued work')
  const remove = vi.spyOn(controller.signal, 'removeEventListener')
  const request = client.request({ method: 'flush' }, controller.signal)
  const settled = vi.fn()
  const observed = request.then((value) => { settled('result'); return value }, (error: unknown) => { settled('error'); throw error })
  const expected = kind === 'result' ? expect(observed).resolves.toBeUndefined() : expect(observed).rejects.toBe(reason)
  const admission = sent()
  if (admission.kind !== 'request') throw new Error('Expected an admitted request')
  expect(Atomics.load(new Int32Array(admission.cancellation), 0)).toBe(0)
  controller.abort(reason)
  expect(Atomics.load(new Int32Array(admission.cancellation), 0)).toBe(1)
  expect(sent(1)).toMatchObject({ kind: 'cancel', sequence: 1, error: { message: reason.message } })
  expect(settled).not.toHaveBeenCalled()
  worker().emit('message', kind === 'result' ? { kind, sequence: 1, value: undefined } : { kind, sequence: 1 })
  await expected
  expect(remove).toHaveBeenCalledExactlyOnceWith('abort', expect.any(Function))
  expect(report).not.toHaveBeenCalled()
  await finish(client)
})

it.each([
  { label: 'malformed envelope', reply: null },
  { label: 'unowned sequence', reply: { kind: 'result', sequence: 99, value: [] } },
  { label: 'invalid operation result', reply: { kind: 'result', sequence: 1, value: 'not a session list' } },
  { label: 'unrequested cancellation', reply: { kind: 'cancelled', sequence: 1 } },
  { label: 'unsolicited shutdown', reply: { kind: 'stopped' } },
])('fails closed for a $label and rejects every pending admission once', async ({ reply }) => {
  const { client, report } = fixture()
  const controller = new AbortController()
  const remove = vi.spyOn(controller.signal, 'removeEventListener')
  const first = expect(client.request({ method: 'list' }, controller.signal)).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  const second = expect(client.request({ method: 'flush' })).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  worker().emit('message', reply)
  await Promise.all([first, second])
  expect(remove).toHaveBeenCalledExactlyOnceWith('abort', expect.any(Function))
  expect(report).toHaveBeenCalledOnce()
  expect(worker().terminate).toHaveBeenCalledOnce()
  const failure = report.mock.calls[0]?.[0]
  await expect(client.request({ method: 'list' })).rejects.toBe(failure)
  await client.stopImports()
  worker().emit('error', new Error('secondary worker error'))
  worker().emit('exit', 1)
  await expect(client.close()).rejects.toBe(failure)
  expect(report).toHaveBeenCalledOnce()
  expect(worker().postMessage).toHaveBeenCalledTimes(2)
})

it('rejects a premature stopped acknowledgement even after close has begun', async () => {
  const { client, report } = fixture()
  const request = expect(client.request({ method: 'list' })).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  const closing = expect(client.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  worker().emit('message', { kind: 'stopped' })
  worker().emit('exit', 0)
  await Promise.all([request, closing])
  expect(report).toHaveBeenCalledOnce()
  expect(report.mock.calls[0]?.[0].cause).toMatchObject({ message: 'SQLite worker stopped before pending work settled' })
})

it.each(['constructor', 'postMessage'] as const)('reports %s failure as an unknown storage outcome', async (where) => {
  const cause = new Error(`${where} failed`)
  if (where === 'constructor') state.startError = cause
  else state.postError = cause
  const { client, report } = fixture()
  const controller = new AbortController()
  const remove = vi.spyOn(controller.signal, 'removeEventListener')
  await expect(client.request({ method: 'list' }, controller.signal)).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN', cause })
  expect(report).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  if (where === 'postMessage') worker().emit('exit', 1)
  await expect(client.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN', cause })
})

it('reports termination failure while retaining the original request outcome', async () => {
  const { client, report } = fixture()
  const cause = new Error('worker isolate crashed')
  const cleanup = new Error('worker termination was rejected')
  const request = expect(client.request({ method: 'list' })).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN', cause })
  worker().terminate.mockRejectedValueOnce(cleanup)
  worker().emit('error', cause)
  await request
  expect(report).toHaveBeenCalledTimes(2)
  expect(report.mock.calls[1]?.[0]).toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN', cause: cleanup })
  worker().emit('exit', 1)
  await expect(client.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN', cause })
})

it('does not acknowledge stopImports or close until their worker checkpoints complete', async () => {
  const { client, report } = fixture()
  const first = client.request({ method: 'list' })
  worker().emit('message', { kind: 'result', sequence: 1, value: [] })
  await first
  const stoppedImports = vi.fn()
  const imports = client.stopImports().then(stoppedImports)
  expect(sent(1)).toMatchObject({ kind: 'request', sequence: 2, operation: { method: 'stop-imports' } })
  expect(stoppedImports).not.toHaveBeenCalled()
  worker().emit('message', { kind: 'result', sequence: 2, value: undefined })
  await imports
  const closing = client.close()
  const finished = vi.fn()
  void closing.then(finished)
  expect(client.close()).toBe(closing)
  expect(sent(2)).toEqual({ kind: 'shutdown' })
  await expect(client.request({ method: 'list' })).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  await client.stopImports()
  worker().emit('message', { kind: 'stopped' })
  await Promise.resolve()
  expect(finished).not.toHaveBeenCalled()
  worker().emit('exit', 0)
  await closing
  expect(report).not.toHaveBeenCalled()
  expect(worker().postMessage).toHaveBeenCalledTimes(3)
})

it('retains a typed shutdown error until the worker has exited', async () => {
  const { client, report } = fixture()
  const request = client.request({ method: 'list' })
  worker().emit('message', { kind: 'result', sequence: 1, value: [] })
  await request
  const closing = expect(client.close()).rejects.toMatchObject({ name: 'RangeError', message: 'final checkpoint failed' })
  worker().emit('message', { kind: 'stopped', error: encodeWorkerError(new RangeError('final checkpoint failed')) })
  worker().emit('exit', 0)
  await closing
  expect(report).not.toHaveBeenCalled()
})

it.each([false, true])('rejects unexpected exit with shutdown acknowledged=%s', async (acknowledged) => {
  const { client, report } = fixture()
  const request = client.request({ method: 'list' })
  worker().emit('message', { kind: 'result', sequence: 1, value: [] })
  await request
  const closing = expect(client.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  if (acknowledged) worker().emit('message', { kind: 'stopped' })
  worker().emit('exit', acknowledged ? 7 : 0)
  await closing
  expect(report).toHaveBeenCalledOnce()
  expect(report.mock.calls[0]?.[0].cause).toMatchObject({ message: `SQLite worker exited unexpectedly (exit ${acknowledged ? 7 : 0})` })
})
