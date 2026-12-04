export interface EventSourceMessage {
  id?: string
  event?: string
  data: string
}

export interface EventSourceParserStreamOptions {
  onComment?: (comment: string) => void
  onRetry?: (retry: number) => void
}

/**
 * Zero-dependency WHATWG Server-Sent Events TransformStream.
 * Drop-in replacement for `EventSourceParserStream` from `eventsource-parser/stream`.
 */
export class EventSourceParserStream extends TransformStream<string, EventSourceMessage> {
  constructor(options: EventSourceParserStreamOptions = {}) {
    let buffer = ''
    let isFirstChunk = true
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
        ...(eventName !== undefined ? { event: eventName } : {}),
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
        let text = chunk
        if (isFirstChunk) {
          isFirstChunk = false
          if (text.startsWith('\uFEFF')) text = text.slice(1)
        }
        buffer += text

        let lineStart = 0
        for (let i = 0; i < buffer.length; i++) {
          const ch = buffer.charCodeAt(i)
          if (ch === 13 /* \r */) {
            if (i + 1 >= buffer.length) break
            const line = buffer.slice(lineStart, i)
            if (buffer.charCodeAt(i + 1) === 10 /* \n */) i += 1
            lineStart = i + 1
            processLine(line, controller)
          } else if (ch === 10 /* \n */) {
            const line = buffer.slice(lineStart, i)
            lineStart = i + 1
            processLine(line, controller)
          }
        }
        buffer = buffer.slice(lineStart)
      },
      flush() {
        // Per WHATWG EventSource spec and DeepSeek Harness `sse.ts`,
        // an unterminated trailing buffer without a blank line is NOT dispatched.
      },
    })
  }
}
