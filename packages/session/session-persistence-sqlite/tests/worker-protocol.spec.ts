/** Validate both directions of the private SQLite transport before publishing results. @module */
import { expect, expectTypeOf, it } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { workerConfigSchema, workerHandleSchema, workerInputSchema, workerOperationSchema, workerOutputSchema, workerResults } from '../src/worker-protocol.ts'
import type { WorkerHandle, WorkerOperation, WorkerResult } from '../src/worker-protocol.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/sqlite-worker-protocol': { value: string }
  }
}

const handle = '49accaf0-6979-4fbc-8120-bc719c38b39a'

it('keeps consumer event augmentations in operation and result declarations', () => {
  expectTypeOf<Extract<WorkerOperation, { method: 'append' }>['events']>().toEqualTypeOf<readonly SessionEvent[]>()
  expectTypeOf<Extract<WorkerOperation, { method: 'receive' }>['events']>().toEqualTypeOf<readonly SessionEvent[]>()
  expectTypeOf<NonNullable<Extract<WorkerOperation, { method: 'create' }>['parentSource']>['events']>()
    .toEqualTypeOf<readonly SessionEvent[]>()
  expectTypeOf<WorkerResult<'read'>['events']>().toEqualTypeOf<readonly SessionEvent[]>()
  expectTypeOf<WorkerResult<'create'>>().toEqualTypeOf<WorkerHandle>()
  const event: SessionEvent<'test/sqlite-worker-protocol'> = {
    type: 'test/sqlite-worker-protocol', seq: SessionSeq(0), time: 1, data: { value: 'consumer event' }, ignorable: true,
  }
  expect(workerOperationSchema.parse({ method: 'append', handle, events: [event] }))
    .toEqual({ method: 'append', handle, events: [event] })
  expect(workerResults.read.parse({ eventState: 'detached', events: [event] }).events).toEqual([event])
})

it('normalizes absent configuration options without inventing explicit undefined keys', () => {
  expect(workerConfigSchema.parse({ root: '/store' })).toEqual({ root: '/store' })
  expect(workerConfigSchema.parse({ root: '/store', compression: undefined, listConcurrency: undefined, recovery: undefined, coldAfterDays: undefined }))
    .toEqual({ root: '/store' })
  const complete = { root: '/store', compression: 'zstd', listConcurrency: 7, recovery: 'report', coldAfterDays: 36500 }
  expect(workerConfigSchema.parse(complete)).toEqual(complete)
  expect(workerConfigSchema.parse({ root: '/store', compression: 'none', recovery: 'replace', coldAfterDays: 0 }))
    .toEqual({ root: '/store', compression: 'none', recovery: 'replace', coldAfterDays: 0 })
})

it.each([
  {}, { root: 5 }, { root: '/store', extra: true }, { root: '/store', compression: 'gzip' },
  { root: '/store', listConcurrency: 0 }, { root: '/store', listConcurrency: 1.5 },
  { root: '/store', recovery: 'ignore' }, { root: '/store', coldAfterDays: -1 },
  { root: '/store', coldAfterDays: 36501 }, { root: '/store', coldAfterDays: 0.5 },
])('rejects malformed worker settings: %j', (value) => {
  expect(workerConfigSchema.safeParse(value).success).toBe(false)
})

it('validates append envelopes while retaining native read format checks', () => {
  const events = oneTurnLog()
  const operation = workerOperationSchema.parse({ method: 'append', handle, events })
  expect(operation).toEqual({ method: 'append', handle, events })
  if (operation.method !== 'append') throw new Error('Expected append operation')
  expect(operation.events).not.toBe(events)
  expect(operation.events[0]).not.toBe(events[0])
  expect(Object.isFrozen(operation.events)).toBe(true)
  const future = { type: 'future/record', seq: 0, time: 1, data: { value: true } }
  expect(workerOperationSchema.parse({ method: 'receive', handle, events: [future] })).toEqual({ method: 'receive', handle, events: [future] })
  expect(workerResults.read.parse({ eventState: 'detached', events: [future] }).events).toEqual([future])
  const retired = { ...future, type: 'tool/code-dispatch' }
  expect(workerOperationSchema.parse({ method: 'append', handle, events: [retired] })).toEqual({ method: 'append', handle, events: [retired] })
  expect(() => workerResults.read.parse({ eventState: 'detached', events: [retired] })).toThrow(/retired event type/)
  expect(workerResults.read.parse({ eventState: 'detached', events: [{ ...future, ignorable: true }] }).events)
    .toEqual([{ ...future, ignorable: true }])
  expect(workerResults.read.parse({ eventState: 'detached', events }).events).toEqual(events)
  expect(() => workerOperationSchema.parse({ method: 'append', handle, events: [{ type: 'turn/start', seq: 0, time: 1 }] })).toThrow()
})

it('checks request sequence and cancellation shared-memory bounds', () => {
  const value = { kind: 'request', sequence: Number.MAX_SAFE_INTEGER, operation: { method: 'list' }, cancellation: new SharedArrayBuffer(4) }
  expect(workerInputSchema.parse(value)).toEqual(value)
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(workerInputSchema.safeParse({ ...value, sequence }).success).toBe(false)
  }
  for (const cancellation of [new ArrayBuffer(4), new SharedArrayBuffer(0), new SharedArrayBuffer(8)]) {
    expect(workerInputSchema.safeParse({ ...value, cancellation }).success).toBe(false)
  }
  expect(workerInputSchema.parse({ kind: 'cancel', sequence: 1, error: { name: 'AbortError', message: 'cancelled' } }))
    .toEqual({ kind: 'cancel', sequence: 1, error: { name: 'AbortError', message: 'cancelled' } })
  expect(workerInputSchema.parse({ kind: 'shutdown' })).toEqual({ kind: 'shutdown' })
})

it.each([
  { method: 'list', extra: true }, { method: 'unknown' },
  { method: 'read', handle, offset: -1, length: 1 }, { method: 'read', handle, offset: 0, length: Number.MAX_SAFE_INTEGER + 1 },
  { method: 'read', handle: 'not-a-handle', offset: 0, length: 1 }, { method: 'open', id: 'session', access: 'admin' },
  { method: 'create', header: meta('session'), inheritedEventCount: -1 },
  { method: 'create', header: meta('session'), parentSource: { sessionId: 'parent', endSeq: -1, events: [] } },
])('rejects malformed operation fields: %j', (value) => {
  expect(workerOperationSchema.safeParse(value).success).toBe(false)
})

it.each([
  { kind: 'result', sequence: 0, value: [] }, { kind: 'result', sequence: 1, value: [], extra: true },
  { kind: 'error', sequence: 1, error: { name: 'Error', message: 7 } }, { kind: 'cancelled', sequence: 1.5 },
  { kind: 'log', level: 'fatal', name: 'sqlite', text: 'failed' }, { kind: 'stopped', error: null },
])('rejects malformed worker responses: %j', (value) => {
  expect(workerOutputSchema.safeParse(value).success).toBe(false)
})

it('normalizes snapshot optionals and validates handle metadata before publication', () => {
  const header = { ...meta('snapshot'), delegationDepth: 0 }
  const minimal = { header, revision: 'revision-1' }
  expect(workerResults.stat.parse(minimal)).toEqual(minimal)
  expect(workerResults.stat.parse({ ...minimal,
    formatStatus: undefined, eventCount: undefined, sizeBytes: undefined, location: undefined,
  })).toEqual(minimal)
  expect(workerResults.stat.parse(undefined)).toBeUndefined()
  const complete = { ...minimal, formatStatus: 'migration-required', eventCount: 8, sizeBytes: 1024, location: { kind: 'sqlite', path: '/store' } }
  expect(workerResults.list.parse([complete])).toEqual([complete])
  expect(workerHandleSchema.parse({ handle, header, access: 'read', inheritedEventCount: 0 }))
    .toEqual({ handle, header, access: 'read', inheritedEventCount: 0 })
  expect(workerResults.create.parse({ handle, header, access: 'write', inheritedEventCount: 8 }))
    .toEqual({ handle, header, access: 'write', inheritedEventCount: 8 })
  expect(workerResults.compact.parse({ beforeBytes: 1024, afterBytes: 512, checkpointPending: true }))
    .toEqual({ beforeBytes: 1024, afterBytes: 512, checkpointPending: true })
})

it.each([
  { method: 'list', value: [{ header: meta('session'), revision: 'r', eventCount: -1 }] },
  { method: 'stat', value: { header: meta('session'), revision: 'r', location: { kind: 'sqlite', path: 5 } } },
  { method: 'open', value: { handle, header: meta('session'), access: 'write', inheritedEventCount: -1 } },
  { method: 'read', value: { eventState: 'shared', events: [] } },
  { method: 'compact', value: { beforeBytes: 10, afterBytes: -1, checkpointPending: false } },
  { method: 'flush', value: true }, { method: 'append', value: [] }, { method: 'close-handle', value: null },
] as const)('rejects an invalid $method acknowledgement', ({ method, value }) => {
  expect(workerResults[method].safeParse(value).success).toBe(false)
})
