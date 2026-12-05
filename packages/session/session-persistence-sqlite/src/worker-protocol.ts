/** Validated private messages between the Session provider and its SQLite worker. @module */
import { z } from 'zod'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { decodeEnvelope, decodeEvent, decodeHeader } from './codec.ts'
import { workerErrorSchema } from './worker-errors.ts'
import type { Config } from './index.ts'

/** Identity of one worker-owned Session handle; never persisted. */
export type WorkerHandleId = Branded<'SqliteWorkerHandleId'>
const handleId = z.uuid().transform(value => brandString<WorkerHandleId>(value))
const sessionId = z.string().transform(SessionId)
const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const header = z.unknown().transform(decodeHeader)
// Append admission validates envelopes; the existing backend owns payload and read-vocabulary validation.
// Explicit schema types preserve the augmentable SessionEvent alias in emitted declarations.
const transportEvent: z.ZodType<SessionEvent> = z.unknown().transform(value => decodeEnvelope(value) as SessionEvent)
const storedEvent: z.ZodType<SessionEvent> = z.unknown().transform(decodeEvent)
const events = z.array(transportEvent).readonly()
const access = z.enum(['read', 'write'])

/** Requests carry logical records; SQL and native resources stay inside the worker. */
export const workerOperationSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('create'), header, inheritedEventCount: offset.transform(SessionLogOffset).optional(),
    parentSource: z.object({ sessionId, endSeq: offset.transform(SessionLogOffset), events }).strict().optional() }).strict(),
  z.object({ method: z.literal('open'), id: sessionId, access }).strict(),
  z.object({ method: z.literal('stat'), id: sessionId }).strict(),
  z.object({ method: z.literal('list') }).strict(),
  z.object({ method: z.literal('flush') }).strict(),
  z.object({ method: z.literal('compact') }).strict(),
  z.object({ method: z.literal('stop-imports') }).strict(),
  z.object({ method: z.literal('read'), handle: handleId, offset, length: offset }).strict(),
  z.object({ method: z.literal('append'), handle: handleId, events }).strict(),
  z.object({ method: z.literal('receive'), handle: handleId, events }).strict(),
  z.object({ method: z.literal('drain-handle'), handle: handleId }).strict(),
  z.object({ method: z.literal('flush-handle'), handle: handleId }).strict(),
  z.object({ method: z.literal('close-handle'), handle: handleId }).strict(),
])

/** Logical operation admitted by the worker. */
export type WorkerOperation = z.output<typeof workerOperationSchema>

/** Provider settings copied once when a worker starts. */
export const workerConfigSchema = z.object({
  root: z.string(), compression: z.enum(['none', 'zstd']).optional(),
  listConcurrency: z.number().int().positive().optional(), recovery: z.enum(['replace', 'report']).optional(),
  coldAfterDays: z.number().int().nonnegative().max(36500).optional(),
}).strict().transform((value): Config => ({ root: value.root,
  ...value.compression === undefined ? {} : { compression: value.compression },
  ...value.listConcurrency === undefined ? {} : { listConcurrency: value.listConcurrency },
  ...value.recovery === undefined ? {} : { recovery: value.recovery },
  ...value.coldAfterDays === undefined ? {} : { coldAfterDays: value.coldAfterDays },
}))

const sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
/** Parent-to-worker envelopes; cancellation flags cover requests queued behind synchronous SQLite work. */
export const workerInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('request'), sequence, operation: workerOperationSchema,
    cancellation: z.instanceof(SharedArrayBuffer).refine(value => value.byteLength === Int32Array.BYTES_PER_ELEMENT) }).strict(),
  z.object({ kind: z.literal('cancel'), sequence, error: workerErrorSchema }).strict(),
  z.object({ kind: z.literal('shutdown') }).strict(),
])

/** Parent-to-worker message. */
export type WorkerInput = z.output<typeof workerInputSchema>

/** Worker-to-parent envelopes; each result is additionally checked against its request. */
export const workerOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('result'), sequence, value: z.unknown() }).strict(),
  z.object({ kind: z.literal('error'), sequence, error: workerErrorSchema }).strict(),
  z.object({ kind: z.literal('cancelled'), sequence }).strict(),
  z.object({ kind: z.literal('log'), level: z.enum(['error', 'warn', 'info', 'debug']), name: z.string(), text: z.string() }).strict(),
  z.object({ kind: z.literal('stopped'), error: workerErrorSchema.optional() }).strict(),
])

/** Worker-to-parent message. */
export type WorkerOutput = z.output<typeof workerOutputSchema>

const snapshot = z.object({
  header, revision: z.string().transform(SessionPersistenceRevision),
  formatStatus: z.enum(['current', 'migration-required']).optional(), eventCount: offset.optional(), sizeBytes: offset.optional(),
  location: z.object({ kind: z.string(), path: z.string() }).strict().optional(),
}).strict().transform(value => ({ header: value.header, revision: value.revision,
  ...value.formatStatus === undefined ? {} : { formatStatus: value.formatStatus },
  ...value.eventCount === undefined ? {} : { eventCount: value.eventCount },
  ...value.sizeBytes === undefined ? {} : { sizeBytes: value.sizeBytes },
  ...value.location === undefined ? {} : { location: value.location },
}))

/** A successfully opened handle, published only after worker-side admission. */
export const workerHandleSchema = z.object({ handle: handleId, header, access,
  inheritedEventCount: offset.transform(SessionLogOffset) }).strict()

/** Metadata for a worker-owned handle. */
export type WorkerHandle = z.output<typeof workerHandleSchema>

/** Per-operation reply validators. Structured cloning always detaches returned event values. */
export const workerResults = {
  create: workerHandleSchema,
  open: workerHandleSchema,
  stat: snapshot.optional(),
  list: z.array(snapshot),
  read: z.object({ eventState: z.literal('detached'), events: z.array(storedEvent).readonly() }).strict(),
  append: z.undefined(), receive: z.undefined(), flush: z.undefined(),
  'stop-imports': z.undefined(),
  'drain-handle': z.undefined(), 'flush-handle': z.undefined(), 'close-handle': z.undefined(),
  compact: z.object({ beforeBytes: offset, afterBytes: offset, checkpointPending: z.boolean() }).strict(),
} as const

/** Reply type associated with a private operation. */
export type WorkerResult<M extends WorkerOperation['method']> = z.output<(typeof workerResults)[M]>
