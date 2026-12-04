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
        data: dataLines.join('\n'),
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
      if (line === '') {
        dispatch(controller)
        return
      }
      if (line.startsWith(':')) {
        options.onComment?.(line.slice(1).startsWith(' ') ? line.slice(2) : line.slice(1))
        return
      }
      const colonIdx = line.indexOf(':')
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
      if (value.startsWith(' ')) value = value.slice(1)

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
          if (text.startsWith('\uFEFF')) text = text.slice(1)
        }
        let lineStart = 0
        for (let i = 0; i < text.length; i++) {
          const ch = text.charCodeAt(i)
          if (discardLf) {
            discardLf = false
            if (ch === 10) {
              lineStart = i + 1
              continue
            }
          }
          if (ch === 13 || ch === 10) {
            const segmentLen = i - lineStart
            if (buffer.length + segmentLen > maxLineChars) {
              throw new RangeError(`SSE line exceeded maximum length of ${maxLineChars} characters`)
            }
            const line = buffer.length === 0 ? text.slice(lineStart, i) : buffer + text.slice(lineStart, i)
            buffer = ''
            lineStart = i + 1
            processLine(line, controller)
            discardLf = ch === 13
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
