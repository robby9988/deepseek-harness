/** Error identity and diagnostic data retained by the private SQLite worker protocol. @module */
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionFormatUnsupportedError, SessionHandleClosedError,
  SessionOwnershipLostError, SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import { decodeWorkerError, encodeWorkerError, workerErrorSchema } from '../src/worker-errors.ts'

function transport(error: unknown): Error {
  return decodeWorkerError(workerErrorSchema.parse(structuredClone(encodeWorkerError(error))))
}

const sessionErrors = [
  { name: 'SessionAlreadyExistsError', create: (id: SessionId) => new SessionAlreadyExistsError(id) },
  { name: 'SessionAlreadyOwnedError', create: (id: SessionId) => new SessionAlreadyOwnedError(id) },
  { name: 'SessionPersistenceNotFoundError', create: (id: SessionId) => new SessionPersistenceNotFoundError(id) },
  { name: 'SessionOwnershipLostError', create: (id: SessionId) => new SessionOwnershipLostError(id) },
  { name: 'SessionHandleClosedError', create: (id: SessionId) => new SessionHandleClosedError(id, 'read') },
  { name: 'SessionReadOnlyError', create: (id: SessionId) => new SessionReadOnlyError(id, 'append') },
]

it.each(sessionErrors)('retains $name identity, session, operation text and cause', ({ create }) => {
  const id = SessionId('worker-owned-session')
  const source = create(id)
  source.cause = new TypeError('invalid stored event')
  const restored = transport(source)
  expect(restored).not.toBe(source)
  expect(restored).toBeInstanceOf(source.constructor)
  expect(restored).toMatchObject({
    name: source.name, message: source.message, sessionId: id, stack: source.stack,
    cause: { name: 'TypeError', message: 'invalid stored event' },
  })
  expect(restored.cause).toBeInstanceOf(TypeError)
})

it.each(sessionErrors)('does not invent a session identity for an incomplete $name record', ({ name, create }) => {
  const restored = decodeWorkerError(workerErrorSchema.parse({ name, message: 'session detail unavailable' }))
  expect(restored).toBeInstanceOf(Error)
  expect(restored).not.toBeInstanceOf(create(SessionId('unrelated-session')).constructor)
  expect(restored).toMatchObject({ name, message: 'session detail unavailable' })
  expect(restored).not.toHaveProperty('sessionId')
})

it('retains corruption identity and its original validation failure', () => {
  const source = new SessionPersistenceCorruptionError('event 7 failed validation', {
    cause: new RangeError('sequence must be positive'),
  })
  const restored = transport(source)
  expect(restored).toBeInstanceOf(SessionPersistenceCorruptionError)
  expect(restored.message).toBe('event 7 failed validation')
  expect(restored.cause).toBeInstanceOf(RangeError)
  expect(restored.cause).toMatchObject({ message: 'sequence must be positive' })
})

it('retains a format refusal and its artifact location without copying unrelated metadata', () => {
  const location = { kind: 'sqlite', path: '/session-store/sessions.sqlite', unrelated: 'private detail' }
  const source = new SessionFormatUnsupportedError('stored format is newer than this runtime', location)
  const restored = transport(source)
  expect(restored).toBeInstanceOf(SessionFormatUnsupportedError)
  expect(restored).toMatchObject({ message: source.message, location: { kind: 'sqlite', path: location.path } })
  expect(restored).toHaveProperty('location', { kind: 'sqlite', path: location.path })
  expect(location.unrelated).toBe('private detail')
})

it('retains HarnessError handling identity, subclass name, code and nested cause', () => {
  const source = new HarnessError('commit outcome unknown', 'SESSION_STORAGE_UNKNOWN', {
    cause: new TypeError('invalid worker reply'),
  })
  source.name = 'StorageFailure'
  const restored = transport(source)
  expect(restored).toBeInstanceOf(HarnessError)
  expect(restored).toMatchObject({
    name: 'StorageFailure', message: 'commit outcome unknown', code: 'SESSION_STORAGE_UNKNOWN', stack: source.stack,
    cause: { name: 'TypeError', message: 'invalid worker reply' },
  })
  expect(restored.cause).toBeInstanceOf(TypeError)
})

it('retains a foreign error name and string code without classifying it as a HarnessError', () => {
  const source = Object.assign(new Error('database is locked'), { name: 'SqliteError', code: 'SQLITE_BUSY' })
  const restored = transport(source)
  expect(restored).not.toBeInstanceOf(HarnessError)
  expect(restored).toMatchObject({ name: 'SqliteError', message: 'database is locked', code: 'SQLITE_BUSY', stack: source.stack })
  expect(Object.keys(restored)).toContain('code')
})

it('does not manufacture a HarnessError code when the worker record omits it', () => {
  const restored = decodeWorkerError(workerErrorSchema.parse({ name: 'HarnessError', message: 'uncoded failure', harness: true }))
  expect(restored).toBeInstanceOf(Error)
  expect(restored).not.toBeInstanceOf(HarnessError)
  expect(restored).toMatchObject({ name: 'HarnessError', message: 'uncoded failure' })
  expect(restored).not.toHaveProperty('code')
})

it('retains repeated aggregate causes without mistaking shared errors for a cycle', () => {
  const shared = new HarnessError('flush failed', 'SESSION_STORAGE_UNKNOWN')
  const source = new AggregateError([shared, shared, null], 'cleanup failed', { cause: shared })
  const restored = transport(source)
  expect(restored).toBeInstanceOf(AggregateError)
  if (!(restored instanceof AggregateError)) throw new Error('Expected aggregate failure')
  expect(restored).toMatchObject({ message: 'cleanup failed', stack: source.stack })
  expect(restored.errors).toHaveLength(3)
  const failures: readonly unknown[] = restored.errors
  for (const error of [restored.cause, ...failures.slice(0, 2)]) {
    expect(error).toBeInstanceOf(HarnessError)
    expect(error).toMatchObject({ message: 'flush failed', code: 'SESSION_STORAGE_UNKNOWN' })
  }
  expect(restored.errors[2]).toMatchObject({ name: 'Error', message: 'null' })
  expect(source.errors[0]).toBe(shared)
  expect(source.cause).toBe(shared)
})

it('recreates an aggregate record whose worker supplied no child failures', () => {
  const restored = decodeWorkerError(workerErrorSchema.parse({ name: 'AggregateError', message: 'cleanup failed' }))
  expect(restored).toBeInstanceOf(AggregateError)
  expect(restored).toHaveProperty('errors', [])
})

it('terminates cyclic causes while preserving the surrounding failure', () => {
  const source = new Error('cleanup re-entered')
  source.cause = source
  const restored = transport(source)
  expect(restored).toMatchObject({ name: 'Error', message: 'cleanup re-entered', stack: source.stack })
  expect(restored.cause).toBeInstanceOf(Error)
  expect(restored.cause).toMatchObject({ name: 'Error', message: '[cyclic error cause]' })
  expect(restored.cause).not.toHaveProperty('cause', expect.any(Error))
  expect(source.cause).toBe(source)
})

it.each([
  { value: undefined, message: 'undefined' },
  { value: null, message: 'null' },
  { value: 42, message: '42' },
  { value: 'caller cancelled', message: 'caller cancelled' },
])('makes a non-Error rejection reportable: $message', ({ value, message }) => {
  const restored = transport(value)
  expect(restored).toBeInstanceOf(Error)
  expect(restored).toMatchObject({ name: 'Error', message })
})

it('omits invalid optional diagnostics and allows errors with no original stack', () => {
  const source = Object.assign(new Error('foreign failure'), {
    code: 5, sessionId: 8, location: { kind: 'sqlite', path: 9 },
  })
  delete source.stack
  const encoded = encodeWorkerError(source)
  expect(encoded).toEqual({ name: 'Error', message: 'foreign failure' })
  expect(transport(source)).toMatchObject({ name: 'Error', message: 'foreign failure' })
  expect(source).toMatchObject({ code: 5, sessionId: 8, location: { kind: 'sqlite', path: 9 } })
})

it.each([
  { name: 'Error', message: 'failure', extra: true },
  { name: 'Error', message: 'failure', code: 5 },
  { name: 'Error', message: 'failure', sessionId: 8 },
  { name: 'Error', message: 'failure', harness: false },
  { name: 'Error', message: 'failure', location: { kind: 'sqlite', path: '/store', extra: true } },
  { name: 'Error', message: 'failure', cause: { name: 'Error', message: 9 } },
  { name: 'AggregateError', message: 'failure', errors: [null] },
])('rejects malformed worker error fields: %j', (record) => {
  expect(workerErrorSchema.safeParse(record).success).toBe(false)
})
