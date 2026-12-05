/** Worker persistence under real lock contention, shutdown and worker loss. @module */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { SqliteWorkerClient } from '../src/worker-client.ts'
import { decodeWorkerError, encodeWorkerError, workerErrorSchema } from '../src/worker-errors.ts'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { LiveAdmissionBudget, LIVE_ADMISSION_MAX_BYTES, LIVE_ADMISSION_MAX_EVENTS } from '../src/live-admission.ts'
import { WorkerSessionPersistence } from '../src/worker-persistence.ts'

function secondTurn(): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(oneTurnLog().length), time: 10, data: { turn: 2 } },
    { type: 'turn/end', seq: SessionSeq(oneTurnLog().length + 1), time: 11, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
}

async function holdWriterLock(path: string) {
  const worker = new Worker(new URL('./fixtures/lock-holder.mjs', import.meta.url), { workerData: path, execArgv: [] })
  const locked = Promise.withResolvers<undefined>()
  const exited = Promise.withResolvers<number>()
  worker.once('message', (value) => { if (value === 'locked') locked.resolve(undefined); else locked.reject(new Error('Missing SQLite lock acknowledgement')) })
  worker.once('error', (error) => { locked.reject(error) })
  worker.once('exit', (code) => {
    locked.reject(new Error(`SQLite lock holder exited before readiness (${code})`))
    exited.resolve(code)
  })
  const release = async (): Promise<void> => {
    worker.postMessage('release')
    expect(await exited.promise).toBe(0)
  }
  onTestFinished(release)
  await locked.promise
  return { release }
}

it('keeps the Host timer and cancellation dispatch available while SQLite holds a competing writer lock', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const writer = await persistence.create(meta('worker-contention'))
  await writer.flush()
  const holder = await holdWriterLock(join(fixture.root, '.segments', 'sessions.sqlite'))
  const abort = new AbortController()
  const reason = new Error('cancel queued append')
  const first = writer.append(oneTurnLog())
  const cancelled = expect(writer.append(secondTurn(), { signal: abort.signal })).rejects.toBe(reason)
  let timerRan = false
  // The timer owns the competing connection's release. An inline busy handler prevents it from releasing
  // the lock until SQLite times out, so the first append rejects instead of reaching its commit.
  const release = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      timerRan = true
      abort.abort(reason)
      void holder.release().then(resolve, reject)
    }, 100)
    onTestFinished(() => { clearTimeout(timer) })
  })
  await Promise.all([first, cancelled, release])
  expect(timerRan).toBe(true)
  expect((await writer.read()).events).toEqual(oneTurnLog())
  await writer.close()
})

it('drains live events and releases worker-owned leases before provider disposal resolves', async () => {
  const fixture = await persistenceFixture()
  const { persistence, context } = await fixture.mount('sqlite')
  const session = context.sessions.create(SessionId('worker-drain'))
  await persistence.create(session.header)
  const events = [session.append('turn/start', { turn: 1 }),
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
  await context.fiber.dispose()
  const next = await fixture.mount('sqlite')
  await using writer = await next.persistence.open(session.id, 'write')
  expect((await writer.read()).events).toEqual(events)
})

it('bounds transport batches and includes live events emitted while close waits on SQLite', async () => {
  const fixture = await persistenceFixture()
  const { persistence, context } = await fixture.mount('sqlite')
  const session = context.sessions.create(SessionId('worker-close-drain'))
  const writer = await persistence.create(session.header)
  await writer.flush()
  const holder = await holdWriterLock(join(fixture.root, '.segments', 'sessions.sqlite'))
  const client: unknown = Reflect.get(writer, 'client')
  if (!(client instanceof SqliteWorkerClient)) throw new Error('Missing worker client')
  for (let turn = 1; turn <= 512; turn++) {
    session.append('turn/start', { turn })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const closing = writer.close()
  let pending = 0
  const released = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending = client['pending'].size
      session.append('turn/start', { turn: 513 })
      session.append('turn/end', { turn: 513, reason: { kind: 'completed' } })
      void holder.release().then(resolve, reject)
    }, 100)
    onTestFinished(() => { clearTimeout(timer) })
  })
  await Promise.all([closing, released])
  expect(pending).toBe(1)
  await using reader = await persistence.open(session.id, 'read')
  expect((await reader.read()).events).toHaveLength(1026)
})

it('drains accepted records but refuses successful flush, close and disposal after live queue overflow', async () => {
  const fixture = await persistenceFixture()
  const { persistence, context } = await fixture.mount('sqlite')
  const session = context.sessions.create(SessionId('worker-overflow'))
  const writer = await persistence.create(session.header)
  for (let turn = 1; turn <= LIVE_ADMISSION_MAX_EVENTS / 2; turn++) {
    session.append('turn/start', { turn })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: LIVE_ADMISSION_MAX_EVENTS / 2 + 1 })
  await expect(writer.flush()).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(persistence.flush()).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  if (!(persistence instanceof WorkerSessionPersistence)) throw new Error('Missing worker persistence')
  const closing = persistence['dispose']()
  persistence['closing'] = closing
  await expect(closing).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(writer.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  const next = await fixture.mount('sqlite')
  await using reader = await next.persistence.open(session.id, 'read')
  expect((await reader.read()).events).toHaveLength(LIVE_ADMISSION_MAX_EVENTS)
})

it('bounds serialized live bytes independently of record count and releases acknowledged admission', () => {
  const budget = new LiveAdmissionBudget()
  const first = oneTurnLog()[0]
  const second = oneTurnLog()[1]
  if (first === undefined || second === undefined) throw new Error('Missing event fixture')
  budget.admit(first, LIVE_ADMISSION_MAX_BYTES)
  budget.acknowledge([first])
  budget.admit(second, LIVE_ADMISSION_MAX_BYTES)
  expect(() =>{  budget.admit(first, 1) }).toThrow(/64 MiB/)
  expect(budget.failure).toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  budget.acknowledge([second])
  expect(() =>{  budget.admit(first, 1) }).toThrow(budget.failure)
  expect(() =>{  budget.acknowledge([second]) }).toThrow(/unowned event/)
})

it('cancels a waiting legacy import during disposal without waiting for the other writer to close', async () => {
  const fixture = await persistenceFixture()
  const legacy = await fixture.mount('jsonl')
  const header = meta('worker-waiting-import')
  const writer = await legacy.persistence.create(header)
  await writer.append(oneTurnLog())
  await writer.flush()
  const next = await fixture.mount('sqlite')
  const opening = next.persistence.open(header.id, 'read')
  const rejected = expect(opening).rejects.toThrow()
  expect((await next.persistence.stat(header.id))?.header.id).toBe(header.id)
  await next.context.fiber.dispose()
  await rejected
  await writer.close()
  const reopened = await fixture.mount('sqlite')
  await using reader = await reopened.persistence.open(header.id, 'read')
  expect((await reader.read()).events).toEqual(oneTurnLog())
})

it('refuses further operations after unexpected worker loss and reports pending writes as unconfirmed', async () => {
  const fixture = await persistenceFixture()
  const failures: Error[] = []
  const client = new SqliteWorkerClient({ root: fixture.root, compression: 'none', coldAfterDays: 0 }, () => {}, (error) => { failures.push(error) })
  onTestFinished(async () => {
    try { await client.close() }
    catch (error: unknown) { expect(error).toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' }) }
  })
  const header = meta('worker-loss')
  const description = await client.request({ method: 'create', header })
  await client.request({ method: 'flush-handle', handle: description.handle })
  const holder = await holdWriterLock(join(fixture.root, '.segments', 'sessions.sqlite'))
  const pending = expect(client.request({ method: 'append', handle: description.handle, events: oneTurnLog() }))
    .rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  const flushing = expect(client.request({ method: 'flush-handle', handle: description.handle }))
    .rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  const lifetime = client['lifetime']
  if (lifetime === undefined) throw new Error('Missing SQLite worker')
  await lifetime.worker.terminate()
  await Promise.all([pending, flushing])
  await expect(client.request({ method: 'stat', id: header.id })).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  await expect(client.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  expect(failures).toHaveLength(1)
  await holder.release()
  const next = await fixture.mount('sqlite')
  await using restored = await next.persistence.open(header.id, 'read')
  const events = (await restored.read()).events
  expect([0, oneTurnLog().length]).toContain(events.length)
  expect(events).toEqual(oneTurnLog().slice(0, events.length))
})

it('keeps provider-wide failure visible after the last failed writer closes', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const writer = await persistence.create(meta('worker-empty-failed-provider'))
  await writer.flush()
  if (!(persistence instanceof WorkerSessionPersistence)) throw new Error('Missing worker persistence')
  const lifetime = persistence['client']['lifetime']
  if (lifetime === undefined) throw new Error('Missing worker lifetime')
  await lifetime.worker.terminate()
  await expect(writer.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  await expect(persistence.flush()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
})

it('joins the failed provider checkpoint when a handle first closes after disposal', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const writer = await persistence.create(meta('worker-close-after-failed-disposal'))
  await writer.flush()
  if (!(persistence instanceof WorkerSessionPersistence)) throw new Error('Missing worker persistence')
  const lifetime = persistence['client']['lifetime']
  if (lifetime === undefined) throw new Error('Missing worker lifetime')
  await lifetime.worker.terminate()
  const closing = persistence['dispose']()
  persistence['closing'] = closing
  await expect(closing).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
  await expect(writer.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNKNOWN' })
})

it('retains persistence error classes, machine codes and nested cleanup failures', () => {
  const cause = new HarnessError('commit state unknown', 'SESSION_STORAGE_UNKNOWN')
  const source = new AggregateError([new SessionAlreadyOwnedError(SessionId('owned')), cause], 'cleanup failed', { cause })
  const restored = decodeWorkerError(workerErrorSchema.parse(structuredClone(encodeWorkerError(source))))
  expect(restored).toBeInstanceOf(AggregateError)
  if (!(restored instanceof AggregateError)) throw new Error('Expected aggregate failure')
  expect(restored.errors[0]).toBeInstanceOf(SessionAlreadyOwnedError)
  expect(restored.errors[1]).toBeInstanceOf(HarnessError)
  expect(restored.cause).toMatchObject({ name: cause.name, code: 'SESSION_STORAGE_UNKNOWN' })
})

it('does not start a worker or materialize storage for an unused provider', async () => {
  const context = new Context()
  const client = new SqliteWorkerClient({ root: '/unused-sqlite-worker' }, () => {}, (error) => { context.logger.error(error) })
  expect(client['lifetime']).toBeUndefined()
  await client.close()
  await context.fiber.dispose()
})
