/** Preserve storage error identities and causes across the private worker boundary. @module */
import { z } from 'zod'
import { SessionId } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionFormatUnsupportedError, SessionHandleClosedError,
  SessionOwnershipLostError, SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'

/** Transportable error record; recursive causes preserve aggregate cleanup failures. */
export interface WorkerError {
  readonly name: string
  readonly message: string
  readonly harness?: true | undefined
  readonly code?: string | undefined
  readonly sessionId?: string | undefined
  readonly stack?: string | undefined
  readonly location?: { readonly kind: string; readonly path: string } | undefined
  readonly cause?: WorkerError | undefined
  readonly errors?: readonly WorkerError[] | undefined
}

/** Validate worker errors before recreating their public identities. */
export const workerErrorSchema: z.ZodType<WorkerError> = z.lazy(() => z.object({
  name: z.string(), message: z.string(), harness: z.literal(true).optional(), code: z.string().optional(), sessionId: z.string().optional(),
  stack: z.string().optional(), location: z.object({ kind: z.string(), path: z.string() }).strict().optional(),
  cause: workerErrorSchema.optional(), errors: z.array(workerErrorSchema).optional(),
}).strict())

/**
 * Snapshot a failure without transferring native Error objects or cyclic causes.
 * @param value - failure to transport.
 * @param seen - ancestors already visited while copying causes.
 * @returns serializable failure details.
 */
export function encodeWorkerError(value: unknown, seen = new Set<unknown>()): WorkerError {
  if (!(value instanceof Error)) return { name: 'Error', message: String(value) }
  if (seen.has(value)) return { name: value.name, message: '[cyclic error cause]' }
  seen.add(value)
  try {
    const location = 'location' in value
      ? z.object({ kind: z.string(), path: z.string() }).safeParse(value.location) : undefined
    return {
      name: value.name, message: value.message,
      ...value instanceof HarnessError ? { harness: true as const } : {},
      ...typeof value.stack === 'string' ? { stack: value.stack } : {},
      ...'code' in value && typeof value.code === 'string' ? { code: value.code } : {},
      ...'sessionId' in value && typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {},
      ...location?.success ? { location: location.data } : {},
      ...value.cause === undefined ? {} : { cause: encodeWorkerError(value.cause, seen) },
      ...value instanceof AggregateError ? { errors: value.errors.map((error: unknown) => encodeWorkerError(error, seen)) } : {},
    }
  } finally { seen.delete(value) }
}

/**
 * Restore the persistence errors callers discriminate with instanceof, name or code.
 * @param value - validated error record.
 * @returns same public error identity, message and nested causes.
 */
export function decodeWorkerError(value: WorkerError): Error {
  const cause = value.cause === undefined ? undefined : decodeWorkerError(value.cause)
  const id = value.sessionId === undefined ? undefined : SessionId(value.sessionId)
  let error: Error
  if (value.harness === true && value.code !== undefined) error = new HarnessError(value.message, value.code, { cause })
  else if (value.name === 'AggregateError') error = new AggregateError(value.errors?.map(decodeWorkerError) ?? [], value.message, { cause })
  else if (value.name === 'SessionAlreadyExistsError' && id !== undefined) error = new SessionAlreadyExistsError(id)
  else if (value.name === 'SessionAlreadyOwnedError' && id !== undefined) error = new SessionAlreadyOwnedError(id)
  else if (value.name === 'SessionPersistenceNotFoundError' && id !== undefined) error = new SessionPersistenceNotFoundError(id)
  else if (value.name === 'SessionOwnershipLostError' && id !== undefined) error = new SessionOwnershipLostError(id)
  else if (value.name === 'SessionHandleClosedError' && id !== undefined) error = new SessionHandleClosedError(id, 'access')
  else if (value.name === 'SessionReadOnlyError' && id !== undefined) error = new SessionReadOnlyError(id, 'access')
  else if (value.name === 'SessionPersistenceCorruptionError') error = new SessionPersistenceCorruptionError(value.message, { cause })
  else if (value.name === 'SessionFormatUnsupportedError') error = new SessionFormatUnsupportedError(value.message, value.location)
  else if (value.name === 'RangeError') error = new RangeError(value.message, { cause })
  else if (value.name === 'TypeError') error = new TypeError(value.message, { cause })
  else error = new Error(value.message, { cause })
  error.name = value.name
  error.message = value.message
  if (value.code !== undefined && value.harness !== true) Object.defineProperty(error, 'code', { value: value.code, enumerable: true })
  if (cause !== undefined) error.cause = cause
  if (value.stack !== undefined) error.stack = value.stack
  return error
}
