/** In-process MessageChannel coverage of the worker's real SQLite protocol and lifetime. @module */
import { MessageChannel } from 'node:worker_threads'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionAlreadyOwnedError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { StorageWorker } from '../src/worker-runtime.ts'
import { decodeWorkerError, encodeWorkerError } from '../src/worker-errors.ts'
import { workerInputSchema, workerOutputSchema, workerResults } from '../src/worker-protocol.ts'
import type { WorkerInput, WorkerOperation, WorkerOutput, WorkerResult } from '../src/worker-protocol.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

async function runtimeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-runtime-'))
  const { port1: host, port2: storage } = new MessageChannel()
  const runtime = new StorageWorker(storage, { root, compression: 'none', coldAfterDays: 0 })
  const pending = new Map<number, (message: WorkerOutput) => void>()
  const stopped = Promise.withResolvers<Extract<WorkerOutput, { kind: 'stopped' }>>()
  const closed = Promise.withResolvers<undefined>()
  const logs: Extract<WorkerOutput, { kind: 'log' }>[] = []
  let stopping = false
  let sequence = 0
  host.once('close', () => { closed.resolve(undefined) })
  host.on('message', (raw: unknown) => {
    const message = workerOutputSchema.parse(raw)
    if (message.kind === 'stopped') { stopping = true; stopped.resolve(message) }
    else if (message.kind === 'log') logs.push(message)
    else { pending.get(message.sequence)?.(message); pending.delete(message.sequence) }
  })
  const send = (message: WorkerInput): void => { host.postMessage(message) }
  const stop = async () => {
    if (!stopping) { stopping = true; send({ kind: 'shutdown' }) }
    const result = await stopped.promise
    await closed.promise
    return result
  }
  onTestFinished(async () => {
    try { await stop() }
    finally { host.close(); storage.close(); await rm(root, { recursive: true, force: true }) }
  })
  await runtime.start()
  const begin = <O extends WorkerOperation>(operation: O, cancelled = false) => {
    const id = ++sequence
    const flag = new SharedArrayBuffer(4)
    if (cancelled) Atomics.store(new Int32Array(flag), 0, 1)
    const reply = new Promise<WorkerResult<O['method']>>((resolve, reject) => {
      pending.set(id, (message) => {
        if (message.kind === 'error') reject(decodeWorkerError(message.error))
        else if (message.kind === 'cancelled') reject(new DOMException('Cancelled by caller', 'AbortError'))
        else if (message.kind === 'result') resolve(workerResults[operation.method].parse(message.value) as WorkerResult<O['method']>)
        else reject(new Error('Unexpected operation response'))
      })
    })
    send({ kind: 'request', sequence: id, cancellation: flag, operation })
    return { reply, id, flag }
  }
  const request = <O extends WorkerOperation>(operation: O) => begin(operation).reply
  return { root, runtime, send, stop, logs, begin, request }
}

it('executes logical operations and retains typed handle ownership across the private protocol', async () => {
  const f = await runtimeFixture()
  const header = meta('runtime-parent')
  const parent = await f.request({ method: 'create', header })
  expect((await f.request({ method: 'stat', id: header.id }))?.header.id).toBe(header.id)
  expect(await f.request({ method: 'stat', id: meta('absent').id })).toBeUndefined()
  await f.request({ method: 'append', handle: parent.handle, events: oneTurnLog() })
  await f.request({ method: 'flush-handle', handle: parent.handle })
  await f.request({ method: 'flush' })
  expect(await f.request({ method: 'list' })).toHaveLength(1)
  await expect(f.request({ method: 'open', id: header.id, access: 'write' })).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
  const reader = await f.request({ method: 'open', id: header.id, access: 'read' })
  expect((await f.request({ method: 'read', handle: reader.handle, offset: 0, length: 100 })).events).toEqual(oneTurnLog())
  const child = await f.request({ method: 'create', header: { ...meta('runtime-child'), isSeeded: true, parentSession: header.id },
    inheritedEventCount: SessionLogOffset(oneTurnLog().length),
    parentSource: { sessionId: header.id, endSeq: SessionLogOffset(oneTurnLog().length), events: oneTurnLog() } })
  expect(child.inheritedEventCount).toBe(oneTurnLog().length)
  await f.request({ method: 'drain-handle', handle: parent.handle })
  await f.request({ method: 'close-handle', handle: child.handle })
  await f.request({ method: 'close-handle', handle: reader.handle })
  await f.request({ method: 'close-handle', handle: parent.handle })
  await expect(f.request({ method: 'read', handle: parent.handle, offset: 0, length: 1 }))
    .rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  await expect(f.request({ method: 'open', id: meta('absent').id, access: 'read' })).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
  expect((await f.request({ method: 'compact' })).checkpointPending).toBe(false)
  expect(await f.stop()).toEqual({ kind: 'stopped' })
})

it('admits whole live batches and rejects requests cancelled before their first storage checkpoint', async () => {
  const f = await runtimeFixture()
  const writer = await f.request({ method: 'create', header: meta('runtime-live') })
  await f.request({ method: 'receive', handle: writer.handle, events: oneTurnLog() })
  await f.request({ method: 'drain-handle', handle: writer.handle })
  await expect(f.begin({ method: 'read', handle: writer.handle, offset: 0, length: 100 }, true).reply)
    .rejects.toMatchObject({ name: 'AbortError' })
  expect((await f.request({ method: 'read', handle: writer.handle, offset: 0, length: 100 })).events).toEqual(oneTurnLog())
})

it('cancels an admitted legacy wait and ignores cancellation after its request has settled', async () => {
  const f = await runtimeFixture()
  const context = new Context()
  onTestFinished(() => context.fiber.dispose())
  await context.plugin(JsonlPersistence, { root: f.root, compression: 'none' })
  const header = meta('runtime-import')
  await using writer = await context.sessionPersistence.create(header)
  await writer.append(oneTurnLog())
  await writer.flush()
  const reading = f.begin({ method: 'open', id: header.id, access: 'read' })
  const refused = expect(reading.reply).rejects.toThrow()
  await f.request({ method: 'stat', id: header.id })
  f.send({ kind: 'cancel', sequence: reading.id, error: encodeWorkerError(new Error('caller cancelled')) })
  await refused
  f.send({ kind: 'cancel', sequence: reading.id, error: encodeWorkerError(new Error('late cancellation')) })
  await f.request({ method: 'stop-imports' })
})

it('reports cleanup failures after releasing storage and closes the message port', async () => {
  const f = await runtimeFixture()
  const writer = await f.request({ method: 'create', header: meta('runtime-cleanup') })
  await f.request({ method: 'append', handle: writer.handle, events: oneTurnLog() })
  const fiber = f.runtime['context'].fiber
  const dispose = fiber.dispose.bind(fiber)
  vi.spyOn(fiber, 'dispose').mockImplementationOnce(async () => { await dispose(); throw new Error('cleanup failed') })
  expect(await f.stop()).toMatchObject({ kind: 'stopped', error: { message: 'cleanup failed' } })
})

it('forwards log values without assuming every Error has a stack', async () => {
  const f = await runtimeFixture()
  const missingStack = new Error('message-only failure')
  delete missingStack.stack
  f.runtime['context'].logger.info('worker detail', 23, new Error('stack failure'), missingStack)
  await f.request({ method: 'list' })
  expect(f.logs.some(message => message.text.includes('message-only failure'))).toBe(true)
  expect(f.logs.some(message => message.text.includes('worker detail 23'))).toBe(true)
})

it('joins pending work during shutdown and refuses duplicate or late request admission', async () => {
  const f = await runtimeFixture()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  vi.spyOn(f.runtime['provider'], 'stat').mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return undefined
  })
  const pending = f.begin({ method: 'stat', id: meta('pending').id })
  await entered.promise
  expect(() =>{  f.runtime['receive']({ kind: 'request', sequence: pending.id,
    cancellation: pending.flag, operation: { method: 'list' } }) }).toThrow(/Duplicate/)
  f.runtime['receive']({ kind: 'shutdown' })
  f.runtime['receive']({ kind: 'shutdown' })
  await expect(f.request({ method: 'stat', id: meta('late').id })).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  release.resolve(undefined)
  await pending.reply
  expect(await f.stop()).toEqual({ kind: 'stopped' })
})

it('retains both import-stop and resource-cleanup failures while joining admitted operations', async () => {
  const f = await runtimeFixture()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const disposed = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  vi.spyOn(f.runtime['provider'], 'stat').mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return undefined
  })
  const pending = f.begin({ method: 'stat', id: meta('pending-cleanup').id })
  await entered.promise
  vi.spyOn(f.runtime['provider'], 'stopImports').mockRejectedValueOnce(new Error('import stop failed'))
  const fiber = f.runtime['context'].fiber
  const dispose = fiber.dispose.bind(fiber)
  vi.spyOn(fiber, 'dispose').mockImplementationOnce(async () => {
    await dispose()
    disposed.resolve(undefined)
    throw new Error('cleanup acknowledgement failed')
  })
  const stopping = f.stop()
  await disposed.promise
  release.resolve(undefined)
  await pending.reply
  const result = await stopping
  expect(result.error).toMatchObject({ name: 'AggregateError', errors: [
    { message: 'import stop failed' }, { message: 'cleanup acknowledgement failed' },
  ] })
})

it('refuses malformed messages, impossible operation tags and foreign handle implementations', async () => {
  const f = await runtimeFixture()
  expect(() =>{  f.runtime['receive']({ kind: 'request', operation: { method: 'unknown' } }) }).toThrow()
  const parsed = vi.spyOn(workerInputSchema, 'parse').mockReturnValueOnce({ kind: 'unknown' } as never)
  try { expect(() =>{  f.runtime['receive']({}) }).toThrow() }
  finally { parsed.mockRestore() }
  await expect(f.runtime['execute']({ method: 'unknown' } as never, new AbortController().signal)).rejects.toThrow()
  const writer = await f.request({ method: 'create', header: meta('foreign-handle') })
  const handle = f.runtime['handles'].get(writer.handle)
  if (handle === undefined) throw new Error('Missing runtime handle')
  f.runtime['handles'].set(writer.handle, {
    id: handle.id, header: handle.header, access: handle.access, inheritedEventCount: handle.inheritedEventCount,
    append: handle.append.bind(handle), read: handle.read.bind(handle), flush: handle.flush.bind(handle),
    close: handle.close.bind(handle), [Symbol.asyncDispose]: handle[Symbol.asyncDispose].bind(handle),
  })
  try { await expect(f.request({ method: 'receive', handle: writer.handle, events: oneTurnLog() })).rejects.toThrow(/foreign/) }
  finally { f.runtime['handles'].set(writer.handle, handle) }
})
