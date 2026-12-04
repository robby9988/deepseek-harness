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
    let singleData: string | undefined
    let dataLines: string[] | undefined

    const dispatch = (controller: TransformStreamDefaultController<EventSourceMessage>) => {
      if (singleData === undefined && dataLines === undefined) {
        eventName = undefined
        return
      }
      const data = dataLines !== undefined ? dataLines.join('\n') : (singleData as string)
      const message: EventSourceMessage = {
        data,
        ...(eventName ? { event: eventName } : {}),
        ...(eventId !== undefined ? { id: eventId } : {}),
      }
      eventName = undefined
      singleData = undefined
      dataLines = undefined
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
      let value = ''
      if (colonIdx !== -1) {
        const valStart = line.charCodeAt(colonIdx + 1) === 32 ? colonIdx + 2 : colonIdx + 1
        value = line.slice(valStart)
      }

      if (field === 'data') {
        if (dataLines !== undefined) {
          dataLines.push(value)
        } else if (singleData === undefined) {
          singleData = value
        } else {
          dataLines = [singleData, value]
          singleData = undefined
        }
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
        const len = text.length
        if (discardLf) {
          discardLf = false
          if (lineStart < len && text.charCodeAt(lineStart) === 10) lineStart++
        }
        let nextLf = text.indexOf('\n', lineStart)
        let nextCr = text.indexOf('\r', lineStart)
        while (nextLf !== -1 || nextCr !== -1) {
          let breakIdx: number
          let isCr: boolean
          if (nextCr !== -1 && (nextLf === -1 || nextCr < nextLf)) {
            breakIdx = nextCr
            isCr = true
          } else {
            breakIdx = nextLf
            isCr = false
          }
          const segment = text.slice(lineStart, breakIdx)
          const line = buffer.length > 0 ? buffer + segment : segment
          buffer = ''
          processLine(line, controller)
          if (isCr) {
            if (breakIdx + 1 < len) {
              lineStart = text.charCodeAt(breakIdx + 1) === 10 ? breakIdx + 2 : breakIdx + 1
            } else {
              lineStart = len
              discardLf = true
            }
          } else {
            lineStart = breakIdx + 1
          }
          if (nextLf !== -1 && nextLf < lineStart) nextLf = text.indexOf('\n', lineStart)
          if (nextCr !== -1 && nextCr < lineStart) nextCr = text.indexOf('\r', lineStart)
        }
        if (lineStart < len) {
          const tail = text.slice(lineStart)
          buffer = buffer.length > 0 ? buffer + tail : tail
        }
      },
      flush() {
        // Per WHATWG EventSource spec and DeepSeek Harness `sse.ts`,
        // an unterminated trailing buffer without a blank line is NOT dispatched.
      },
    })
  }
}
