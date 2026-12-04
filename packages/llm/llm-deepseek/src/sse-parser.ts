/** Incremental SSE framing over decoded text; unterminated events are discarded. */

/** One complete SSE event; an empty event name uses the default event type. */
export interface EventSourceMessage {
  id?: string
  event?: string
  data: string
}

/** Optional transport activity and reconnection metadata consumers. */
export interface EventSourceParserStreamOptions {
  onComment?: (comment: string) => void
  onRetry?: (retry: number) => void
}

/**
 * Decode complete Server-Sent Events with LF, CRLF or CR line endings.
 * A trailing event without a blank line is discarded, including at EOF.
 */
export class EventSourceParserStream extends TransformStream<string, EventSourceMessage> {
  constructor(options: EventSourceParserStreamOptions = {}) {
    let buffer = ''
    let isFirstChunk = true
    let discardLf = false
    let eventName: string | undefined
    let eventId: string | undefined
    let dataLines: string[] = []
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
            const line = buffer + text.slice(lineStart, i)
            buffer = ''
            lineStart = i + 1
            processLine(line, controller)
            discardLf = ch === 13
          }
        }
        buffer += text.slice(lineStart)
      },
      flush() {
        // Per WHATWG EventSource spec and DeepSeek Harness `sse.ts`,
        // an unterminated trailing buffer without a blank line is NOT dispatched.
      },
    })
  }
}
