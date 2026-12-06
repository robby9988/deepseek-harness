/** In-flight prepared read acquisitions owned by one native tool batch. @module */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** One acquisition with its remaining uncancelled participants. */
interface ReadFlight {
  readonly controller: AbortController
  readonly value: Promise<JsonValue>
  participants: number
}

/** One caller's participation; settled values are never cached. */
interface ReadParticipation {
  readonly hit: boolean
  readonly signal: AbortSignal
  readonly value: Promise<JsonValue>
}

/**
 * Shares only explicitly prepared acquisitions within one batch. Every caller
 * awaits acquisition quiescence; one cancellation does not cancel other
 * callers, while the last cancellation aborts and withdraws the acquisition.
 */
export class ToolReadSingleflight {
  private readonly flights = new WeakMap<object, WeakMap<object, Map<string, ReadFlight>>>()

  /**
   * Join an equal active acquisition or start one after this caller prepared it.
   * @param definition - exact definition captured and rechecked by the pipeline.
   * @param scope - exact provider and authority identity captured by this caller's preparation.
   * @param args - frozen lossless arguments, with object key order ignored.
   * @param preparedKey - provider-owned identity of the prepared execution scope.
   * @param signal - this caller's cancellation, including around-dispatch policy.
   * @param run - acquisition returning a detached, frozen canonical value.
   * @returns whether this caller joined and its quiescent acquisition promise.
   */
  join(
    definition: object,
    scope: object,
    args: JsonValue,
    preparedKey: string,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<JsonValue>,
  ): ReadParticipation {
    signal.throwIfAborted()
    const key = `${JSON.stringify(preparedKey)}:${canonicalArguments(args)}`
    let scopes = this.flights.get(definition)
    if (scopes === undefined) {
      scopes = new WeakMap()
      this.flights.set(definition, scopes)
    }
    let entries = scopes.get(scope)
    if (entries === undefined) {
      entries = new Map()
      scopes.set(scope, entries)
    }
    const existing = entries.get(key)
    if (existing !== undefined) {
      return { hit: true, signal: existing.controller.signal, value: this.participate(entries, key, existing, signal) }
    }

    const completion = Promise.withResolvers<JsonValue>()
    const flight: ReadFlight = {
      controller: new AbortController(), value: completion.promise, participants: 0,
    }
    entries.set(key, flight)
    const value = this.participate(entries, key, flight, signal)
    const acquire = async (): Promise<JsonValue> => {
      try {
        return await run(flight.controller.signal)
      } finally {
        if (entries.get(key) === flight) entries.delete(key)
      }
    }
    void acquire().then(completion.resolve, completion.reject)
    return { hit: false, signal: flight.controller.signal, value }
  }

  /** Retain a caller until acquisition settlement, even when it cancels. */
  private async participate(entries: Map<string, ReadFlight>, key: string, flight: ReadFlight, signal: AbortSignal): Promise<JsonValue> {
    flight.participants += 1
    const abort = (): void => {
      flight.participants -= 1
      if (flight.participants !== 0) return
      if (entries.get(key) === flight) entries.delete(key)
      flight.controller.abort(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await flight.value
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}

/** Serialize admitted JSON without recursion or object insertion-order differences. */
function canonicalArguments(value: JsonValue): string {
  type Part = { kind: 'value'; value: JsonValue } | { kind: 'text'; text: string }
  const pending: Part[] = [{ kind: 'value', value }]
  const parts: string[] = []
  while (pending.length > 0) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
    const part = pending.pop()!
    if (part.kind === 'text') {
      parts.push(part.text)
      continue
    }
    const item = part.value
    if (item === null || typeof item !== 'object') {
      parts.push(JSON.stringify(item))
      continue
    }
    if (Array.isArray(item)) {
      parts.push('[')
      pending.push({ kind: 'text', text: ']' })
      for (let index = item.length - 1; index >= 0; index -= 1) {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- admitted lossless arrays have every index
        pending.push({ kind: 'value', value: item[index]! })
        if (index > 0) pending.push({ kind: 'text', text: ',' })
      }
    } else {
      parts.push('{')
      pending.push({ kind: 'text', text: '}' })
      const keys = Object.keys(item).sort()
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- captured keys all exist in admitted frozen arguments
        const key = keys[index]!
        // oxlint-disable-next-line typescript/no-non-null-assertion -- captured keys all exist in admitted frozen arguments
        pending.push({ kind: 'value', value: item[key]! })
        pending.push({ kind: 'text', text: `${JSON.stringify(key)}:` })
        if (index > 0) pending.push({ kind: 'text', text: ',' })
      }
    }
  }
  return parts.join('')
}
