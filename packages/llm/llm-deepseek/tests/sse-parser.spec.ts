/** SSE line endings and metadata remain independent of transport chunk boundaries. */
import { describe, expect, it } from 'vitest'
import { EventSourceParserStream, type EventSourceMessage, type EventSourceParserStreamOptions } from '../src/sse-parser.ts'

async function parse(chunks: readonly string[], options?: EventSourceParserStreamOptions) {
  const source = new ReadableStream<string>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  } })
  const messages: EventSourceMessage[] = []
  for await (const message of source.pipeThrough(new EventSourceParserStream(options))) messages.push(message)
  return messages
}

describe('SSE parser', () => {
  it.each(['\n', '\r\n', '\r'])('dispatches a terminal frame with %j line endings at every split', async (newline) => {
    const input = `event: message_stop${newline}data: {"type":"message_stop"}${newline}${newline}`
    for (let split = 0; split <= input.length; split++) {
      expect(await parse([input.slice(0, split), '', input.slice(split)]))
        .toEqual([{ event: 'message_stop', data: '{"type":"message_stop"}' }])
    }
  })

  it('omits empty event names and discards event names that have no data', async () => {
    expect(await parse(['event: unused\n\nevent:\ndata: first\n\ndata: second\n\n']))
      .toEqual([{ data: 'first' }, { data: 'second' }])
  })

  it('strips a leading BOM after empty chunks and decodes multiline data and comments', async () => {
    const comments: string[] = []
    const retries: number[] = []
    const input = '\uFEFF: heartbeat\r\n:bare\nretry: 42\nretry: invalid\n'
      + 'unknown: ignored\nid: valid\nid: bad\0id\nevent: message\ndata: first\ndata: second\n\n'
      + 'id:\ndata\n\n'
    expect(await parse(['', ...input.split('')], { onComment: value => comments.push(value), onRetry: value => retries.push(value) }))
      .toEqual([{ id: 'valid', event: 'message', data: 'first\nsecond' }, { id: '', data: '' }])
    expect(comments).toEqual(['heartbeat', 'bare'])
    expect(retries).toEqual([42])
  })

  it('discards unterminated events and metadata-only frames', async () => {
    expect(await parse([': heartbeat\nretry: 1\nid: id\n\nevent: no-data\n\n'])).toEqual([])
    expect(await parse(['data: complete\n\ndata: incomplete\n'])).toEqual([{ data: 'complete' }])
    expect(await parse(['data: incomplete'])).toEqual([])
  })

  it('rejects lines and events exceeding configured safety bounds', async () => {
    await expect(parse(['data: ' + 'x'.repeat(80) + '\n\n'], { maxLineChars: 32 }))
      .rejects.toThrow(RangeError)
    await expect(parse(['data: 1234567890\ndata: 1234567890\n\n'], { maxEventChars: 15 }))
      .rejects.toThrow(RangeError)
  })
})
