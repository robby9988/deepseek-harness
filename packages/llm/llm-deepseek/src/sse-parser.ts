/** Incremental SSE framing over decoded text; unterminated events are discarded. */

/** Default maximum characters buffered for a single SSE line (16 MiB). */
export const DEFAULT_MAX_SSE_LINE_CHARS = 16 * 1024 * 1024

/** Default maximum characters accumulated across data lines in one SSE event (32 MiB). */
export const DEFAULT_MAX_SSE_EVENT_CHARS = 32 * 1024 * 1024

/** One complete SSE event; an empty event name uses the default event type. */
export interface EventSourceMessage {
  id?: string
  event?: string
  data: string
}

/** Optional transport activity, reconnection metadata, and safety bounds. */
export interface EventSourceParserStreamOptions {
  onComment?: (comment: string) => void
  onRetry?: (retry: number) => void
  /** Maximum characters permitted in a single line before failing closed. */
  maxLineChars?: number
  /** Maximum characters permitted across all `data:` lines in one event before failing closed. */
  maxEventChars?: number
}

/**
 * Decode complete Server-Sent Events with LF, CRLF or CR line endings.
 * A trailing event without a blank line is discarded, including at EOF.
 */
export class EventSourceParserStream extends TransformStream<string, EventSourceMessage> {
  constructor(options: EventSourceParserStreamOptions = {}) {
    const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_SSE_LINE_CHARS
    const maxEventChars = options.maxEventChars ?? DEFAULT_MAX_SSE_EVENT_CHARS
    let buffer = ''
    let isFirstChunk = true
    let discardLf = false
    let eventName: string | undefined
    let eventId: string | undefined
    let dataLines: string[] = []
    let eventChars = 0
    let hasData = false

    const dispatch = (controller: TransformStreamDefaultController<EventSourceMessage>) => {
      if (!hasData) {
        eventName = undefined
        return
      }
      const message: EventSourceMessage = {
        data: dataLines.length === 1 ? (dataLines[0] as string) : dataLines.join('\n'),
        ...(eventName ? { event: eventName } : {}),
        ...(eventId !== undefined ? { id: eventId } : {}),
      }
      eventName = undefined
      dataLines = []
      eventChars = 0
      hasData = false
      controller.enqueue(message)
    }

    const processLine = (line: string, controller: TransformStreamDefaultController<EventSourceMessage>) => {
      if (line.length === 0) {
        dispatch(controller)
        return
      }
      if (line.charCodeAt(0) === 58) {
        options.onComment?.(line.charCodeAt(1) === 32 ? line.slice(2) : line.slice(1))
        return
      }
      const colonIdx = line.indexOf(':')
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
      if (value.charCodeAt(0) === 32) value = value.slice(1)

      if (field === 'data') {
        eventChars += value.length + (hasData ? 1 : 0)
        if (eventChars > maxEventChars) {
          throw new RangeError(`SSE event data exceeded maximum size of ${maxEventChars} characters`)
        }
        dataLines.push(value)
        hasData = true
      } else if (field === 'event') {
        eventName = value
      } else if (field === 'id') {
        if (!value.includes('\0')) eventId = value
      } else if (field === 'retry') {
        if (/^\d+$/u.test(value)) options.onRetry?.(Number(value))
      }
    }

    super({
      transform(chunk, controller) {
        if (chunk.length === 0) return
        let text = chunk
        if (isFirstChunk) {
          isFirstChunk = false
          if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
        }
        let lineStart = 0
        if (discardLf) {
          discardLf = false
          if (text.charCodeAt(0) === 10) lineStart = 1
        }
        // Native indexOf scan avoids per-character JS loop overhead on large SSE payloads.
        let nextLf = text.indexOf('\n', lineStart)
        let nextCr = text.indexOf('\r', lineStart)
        while (nextLf !== -1 || nextCr !== -1) {
          const isCr = nextCr !== -1 && (nextLf === -1 || nextCr < nextLf)
          const idx = isCr ? nextCr : nextLf
          const segmentLen = idx - lineStart
          if (buffer.length + segmentLen > maxLineChars) {
            throw new RangeError(`SSE line exceeded maximum length of ${maxLineChars} characters`)
          }
          const line = buffer.length === 0 ? text.slice(lineStart, idx) : buffer + text.slice(lineStart, idx)
          buffer = ''
          processLine(line, controller)
          if (isCr) {
            if (idx + 1 < text.length) {
              lineStart = text.charCodeAt(idx + 1) === 10 ? idx + 2 : idx + 1
            } else {
              lineStart = text.length
              discardLf = true
            }
            nextCr = lineStart < text.length ? text.indexOf('\r', lineStart) : -1
            if (nextLf !== -1 && nextLf < lineStart) {
              nextLf = lineStart < text.length ? text.indexOf('\n', lineStart) : -1
            }
          } else {
            lineStart = idx + 1
            nextLf = lineStart < text.length ? text.indexOf('\n', lineStart) : -1
          }
        }
        const tailLen = text.length - lineStart
        if (tailLen > 0) {
          if (buffer.length + tailLen > maxLineChars) {
            throw new RangeError(`SSE line exceeded maximum length of ${maxLineChars} characters`)
          }
          buffer += text.slice(lineStart)
        }
      },
      flush() {
        // Per WHATWG EventSource spec and DeepSeek Harness `sse.ts`,
        // an unterminated trailing buffer without a blank line is NOT dispatched.
      },
    })
  }
}
