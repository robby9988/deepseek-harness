/** Host admission, cancellation and cleanup around real worker-owned storage. @module */
import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionId, SessionLogOffset, SessionSeq, buildForkSeed, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { WorkerSessionPersistence } from '../src/worker-persistence.ts'
import { LIVE_ADMISSION_MAX_BYTES } from '../src/live-admission.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

interface HostHandle extends SessionHandle {
  receive(event: SessionEvent): Promise<void>
  drainAdmission(): Promise<void>
  closeStorage(): Promise<void>
  closedByProvider(): void
}

function assertHostHandle(handle: SessionHandle): asserts handle is HostHandle {
  for (const method of ['receive', 'drainAdmission', 'closeStorage', 'closedByProvider']) {
    if (typeof Reflect.get(handle, method) !== 'function') throw new Error(`Missing Host handle ${method}`)
  }
}

async function fixture() {
  const storage = await persistenceFixture()
  const mounted = await storage.mount('sqlite')
  if (!(mounted.persistence instanceof WorkerSessionPersistence)) throw new Error('Missing worker persistence')
  return { ...storage, ...mounted, persistence: mounted.persistence, client: mounted.persistence['client'] }
}

function dispose(persistence: WorkerSessionPersistence): Promise<void> {
  return persistence['closing'] ??= persistence['dispose']()
}

it('checks pre-aborted read and flush before waiting for live admission', async () => {
  const f = await fixture()
  await using writer = await f.persistence.create(meta('already-cancelled'))
  assertHostHandle(writer)
  const unexpected = vi.spyOn(writer, 'drainAdmission').mockImplementation(() => { throw new Error('waited for admission') })
  const reason = new Error('already cancelled')
  const signal = AbortSignal.abort(reason)
  try {
    await expect(writer.read(0, 10, { signal })).rejects.toBe(reason)
    await expect(writer.flush({ signal })).rejects.toBe(reason)
    expect(unexpected).not.toHaveBeenCalled()
  } finally { unexpected.mockRestore() }
})

it.each(['control', 'handle'] as const)('drains healthy handles after a %s cleanup failure and concurrent admission', async (kind) => {
  const f = await fixture()
  const session = f.context.sessions.create(SessionId('admission-during-disposal'))
  const first = await f.persistence.create(session.header)
  const second = await f.persistence.create(meta('delayed-disposal'))
  assertHostHandle(first); assertHostHandle(second)
  const firstDone = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  const original = first.drainAdmission.bind(first)
  const drained = vi.spyOn(first, 'drainAdmission').mockImplementationOnce(async () => {
    await original()
    firstDone.resolve(undefined)
  })
  const failure = new Error(`${kind} cleanup failed`)
  if (kind === 'control') vi.spyOn(f.client, 'stopImports').mockRejectedValueOnce(failure)
  vi.spyOn(second, 'drainAdmission').mockImplementationOnce(async () => {
    await release.promise
    if (kind === 'handle') throw failure
  })
  const stopping = dispose(f.persistence)
  const refused = expect(stopping).rejects.toBe(failure)
  await firstDone.promise
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  release.resolve(undefined)
  await refused
  expect(drained).toHaveBeenCalledTimes(2)
  await expect(first.close()).rejects.toBe(failure)
  const next = await f.mount('sqlite')
  await using reader = await next.persistence.open(session.id, 'read')
  expect((await reader.read()).events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
})

it('closes late-created handles when provider disposal finishes before their Host publication', async () => {
  const f = await fixture()
  const ready = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  const request = f.client.request.bind(f.client)
  vi.spyOn(f.client, 'request').mockImplementationOnce(async (...args) => {
    const result = await request(...args)
    ready.resolve(undefined)
    await release.promise
    return result
  })
  const creating = f.persistence.create(meta('late-created'))
  const refused = expect(creating).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  await ready.promise
  await dispose(f.persistence)
  release.resolve(undefined)
  await refused
  expect(f.persistence['handles'].size).toBe(0)
  await expect(f.persistence.flush()).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
})

it('releases a handle when cancellation arrives after worker admission but before Host publication', async () => {
  const f = await fixture()
  const header = meta('cancelled-publication')
  const initial = await f.persistence.create(header)
  await initial.append(oneTurnLog())
  await initial.close()
  const abort = new AbortController(), reason = new Error('cancelled after admission')
  const request = f.client.request.bind(f.client)
  vi.spyOn(f.client, 'request').mockImplementationOnce(async (...args) => {
    const result = await request(...args)
    abort.abort(reason)
    return result
  })
  await expect(f.persistence.open(header.id, 'write', { signal: abort.signal })).rejects.toBe(reason)
  await using restored = await f.persistence.open(header.id, 'write')
  expect((await restored.read()).events).toEqual(oneTurnLog())
})

it('drains parent live admission before creating shared-prefix forks', async () => {
  const f = await fixture()
  const session = f.context.sessions.create(SessionId('live-parent'))
  const writer = await f.persistence.create(session.header)
  const events = oneTurnLog()
  assertHostHandle(writer)
  for (const event of events) await writer.receive(event)
  const options = { inheritedEventCount: SessionLogOffset(events.length),
    parentSource: { sessionId: session.id, endSeq: SessionLogOffset(events.length), events } }
  const child = await f.persistence.create({ ...meta('live-child'), isSeeded: true, parentSession: session.id }, options)
  const inherited = buildForkSeed(events, SessionSeq(events.length - 1))
  await child.append(inherited.slice(events.length))
  expect((await child.read()).events).toEqual(inherited)
  await child.close()
  await writer.close()
  const next = await f.persistence.create({ ...meta('closed-parent-child'), isSeeded: true, parentSession: session.id }, options)
  await next.append(inherited.slice(events.length))
  expect((await next.read()).events).toEqual(inherited)
  await next.close()
  expect((await f.persistence.compactStorage()).checkpointPending).toBe(false)
})

it.each([new Error('admission rejected'), 'non-Error admission rejection'])('retains admission failures through later checkpoints: %s', async (failure) => {
  const f = await fixture()
  const session = f.context.sessions.create(SessionId('rejected-admission'))
  const writer = await f.persistence.create(session.header)
  assertHostHandle(writer)
  const reported = Promise.withResolvers<undefined>()
  f.context.logger.exporter({ levels: { default: 3 }, export: (message) => {
    if (message.args.map(String).join(' ').includes(String(failure))) reported.resolve(undefined)
  } })
  vi.spyOn(f.client, 'request').mockRejectedValueOnce(failure)
  session.append('turn/start', { turn: 1 })
  await reported.promise
  await expect(writer.read()).rejects.toThrow(failure instanceof Error ? failure.message : failure)
  await expect(writer.receive(oneTurnLog()[1] as SessionEvent)).rejects.toThrow()
  await expect(writer.flush()).rejects.toThrow()
  await expect(writer.close()).rejects.toThrow()
  await expect(writer.receive(oneTurnLog()[1] as SessionEvent)).rejects.toThrow(/closed handle/)
  await writer.closeStorage()
})

it('latches invalid live JSON and keeps independent cleanup failures in an aggregate', async () => {
  const f = await fixture()
  const writer = await f.persistence.create(meta('invalid-live-json'))
  assertHostHandle(writer)
  const invalid = oneTurnLog()[0]
  if (invalid === undefined) throw new Error('Missing event fixture')
  Object.defineProperty(invalid, 'cyclic', { value: invalid, enumerable: true })
  await expect(writer.receive(invalid)).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  vi.spyOn(f.client, 'request').mockRejectedValueOnce(new Error('worker flush failed'))
  await expect(writer.flush()).rejects.toBeInstanceOf(AggregateError)
  const failure = new Error('worker close failed')
  vi.spyOn(f.client, 'request').mockRejectedValueOnce(failure)
  await expect(writer.close()).rejects.toBeInstanceOf(AggregateError)
})

it('refuses new writers and existing sibling mutations after a provider-wide capacity failure', async () => {
  const f = await fixture()
  const writer = await f.persistence.create(meta('capacity-sibling'))
  assertHostHandle(writer)
  const event = oneTurnLog()[0]
  if (event === undefined) throw new Error('Missing event fixture')
  expect(() =>{  f.persistence['admission'].admit(event, LIVE_ADMISSION_MAX_BYTES + 1) }).toThrow()
  await expect(f.persistence.create(meta('capacity-new'))).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(f.persistence.open(writer.id, 'read')).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(writer.append(oneTurnLog())).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(writer.receive(event)).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
  await expect(writer.close()).rejects.toMatchObject({ code: 'SESSION_STORAGE_FAILED' })
})

it('joins provider disposal when it begins during a local handle close', async () => {
  const f = await fixture()
  const writer = await f.persistence.create(meta('overlapping-close'))
  assertHostHandle(writer)
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  vi.spyOn(writer, 'drainAdmission').mockImplementationOnce(async () => { entered.resolve(undefined); await release.promise })
  const closing = writer.close()
  await entered.promise
  const stopping = dispose(f.persistence)
  release.resolve(undefined)
  await Promise.all([closing, stopping])
})

it('routes Session checkpoints and reports observer cleanup failures without leaving ownership behind', async () => {
  const f = await fixture()
  const session = f.context.sessions.prepare(SessionId('observer-owner'))
  const detach = f.context.sessions.enter(session)
  onTestFinished(detach)
  f.context.sessions.announce(session)
  const writer = await f.persistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await f.context.sessions.flush(session)
  const reported = Promise.withResolvers<undefined>(), logs: string[] = []
  f.context.logger.exporter({ levels: { default: 3 }, export: (message) => {
    const text = message.args.map(String).join(' ')
    logs.push(text)
    if (text.includes('observer close failed')) reported.resolve(undefined)
  } })
  vi.spyOn(writer, 'close').mockRejectedValueOnce(new Error('observer close failed'))
  detach()
  await reported.promise
  await writer.close()
  f.client['log']({ kind: 'log', level: 'warn', name: 'sqlite', text: 'worker warning' })
  expect(logs).toContain('worker warning')
  const unowned = f.context.sessions.create(SessionId('observer-without-handle'))
  unowned.append('turn/start', { turn: 1 })
  await f.context.sessions.flush(unowned)
})
