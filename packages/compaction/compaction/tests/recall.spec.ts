import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compactCheckpointSource,
  CompactionId,
  extractKeywordLine,
  formatCheckpointFooter,
  parseCheckpointFooter,
  renderTranscriptEvents,
} from '@deepseek-ai/dsh-compaction'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'

type AttachmentId = Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

const COMPACTION_ID = CompactionId('cmp-recall')

describe('recall helpers', () => {
  it('formats and round-trips stub and state footers deterministically', () => {
    const stubFooter = formatCheckpointFooter('stub', SessionSeq(12), {
      start: SessionSeq(1),
      end: SessionSeq(8),
    })
    expect(stubFooter).toBe(
      '[checkpoint c12: shadows conversation span #1\u2013#8; originals retrievable via history_read]',
    )
    expect(parseCheckpointFooter(`Summary line\nKeywords: foo, bar\n${stubFooter}\n\n`)).toEqual({
      kind: 'stub',
      summarySeq: SessionSeq(12),
      startSeq: SessionSeq(1),
      endSeq: SessionSeq(8),
    })

    const stateFooter = formatCheckpointFooter('state', SessionSeq(42), {
      start: SessionSeq(20),
      end: SessionSeq(3),
    })
    expect(stateFooter).toBe(
      '[state checkpoint c42: shadows conversation span #20\u2013#3; originals retrievable via history_read]',
    )
    expect(parseCheckpointFooter(stateFooter)).toEqual({
      kind: 'state',
      summarySeq: SessionSeq(42),
      startSeq: SessionSeq(20),
      endSeq: SessionSeq(3),
    })
  })

  it('rejects missing, malformed, non-trailing, or unsafe-integer footers', () => {
    expect(parseCheckpointFooter('plain text without footer')).toBeNull()
    const valid = formatCheckpointFooter('stub', SessionSeq(5), {
      start: SessionSeq(1),
      end: SessionSeq(4),
    })
    expect(parseCheckpointFooter(`${valid}\ntrailing prose`)).toBeNull()
    expect(parseCheckpointFooter('[checkpoint c5: shadows conversation span #1-#4; originals retrievable via history_read]')).toBeNull()
    expect(parseCheckpointFooter(
      '[checkpoint c99999999999999999999999: shadows conversation span #1\u2013#2; originals retrievable via history_read]',
    )).toBeNull()
  })

  it('extracts non-empty Keywords lines from stubs', () => {
    expect(extractKeywordLine('Did thing.\n  Keywords: EACCES, retryMs=200  \n[footer]')).toBe(
      'Keywords: EACCES, retryMs=200',
    )
    expect(extractKeywordLine('Did thing.\nKeywords:   \n[footer]')).toBeNull()
    expect(extractKeywordLine('Did thing without keywords.')).toBeNull()
  })

  it('renders only conversation message events and labels state/legacy checkpoints when requested', () => {
    const session = Session.create(brandString<SessionId>('recall-render'))
    const stateFooter = formatCheckpointFooter('state', SessionSeq(9), {
      start: SessionSeq(1),
      end: SessionSeq(4),
    })
    const stubFooter = formatCheckpointFooter('stub', SessionSeq(11), {
      start: SessionSeq(5),
      end: SessionSeq(6),
    })
    const events: SessionEvent[] = []
    events.push(session.append('turn/start', { turn: 1 }))
    events.push(session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('system instructions'),
    }, { surfaceOp: 'append' }))
    events.push(session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    events.push(session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'inspect this' },
        {
          type: 'image',
          attachment: {
            attachmentId: brandString<AttachmentId>('sha256:' + 'a'.repeat(64)),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    events.push(session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `State body\n${stateFooter}` }],
      source: compactCheckpointSource(COMPACTION_ID),
    }), { surfaceOp: 'append' }))
    events.push(session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Legacy checkpoint body' }],
      source: compactCheckpointSource(COMPACTION_ID),
    }), { surfaceOp: 'append' }))
    events.push(session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Stub body\n${stubFooter}` }],
      source: compactCheckpointSource(COMPACTION_ID),
    }), { surfaceOp: 'append' }))
    events.push(session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: 'private thought' }],
        source: { provider: 'mock', model: 'm' },
      }),
    }, { surfaceOp: 'append' }))
    events.push(session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'hidden' },
          { type: 'text', text: 'calling tool' },
          { type: 'tool-call', id: brandString<ToolCallId>('call-1'), name: 'read_file', arguments: '{"path":"a.ts"}' },
        ],
        source: { provider: 'mock', model: 'm' },
      }),
    }, { surfaceOp: 'append' }))
    events.push(session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('call-1'),
        content: [{ type: 'text', text: '' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' }))
    events.push(session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('call-2'),
        content: [{ type: 'text', text: 'ok output' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' }))
    events.push(session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('call-3'),
        content: [{ type: 'text', text: '' }],
        isError: true,
      }),
    }, { surfaceOp: 'append' }))
    events.push(session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('call-4'),
        content: [{ type: 'text', text: 'boom' }],
        isError: true,
      }),
    }, { surfaceOp: 'append' }))

    const unlabeled = renderTranscriptEvents(events)
    expect(unlabeled).not.toContain('system instructions')
    expect(unlabeled).not.toContain('private thought')
    expect(unlabeled).not.toContain('hidden')
    expect(unlabeled).not.toContain('[prior state checkpoint]')
    expect(unlabeled).toContain('User:\ninspect this\n[image]')
    expect(unlabeled).toContain('Assistant:\ncalling tool\n[tool call read_file: {"path":"a.ts"}]')
    expect(unlabeled).toContain('Tool result:\nok output')
    expect(unlabeled).toContain('Tool result:\n[error]\nboom')
    expect(unlabeled).toContain('Tool result:\n[error]')

    const labeled = renderTranscriptEvents(events, { labelStateCheckpoints: true })
    expect(labeled).toContain(`User:\n[prior state checkpoint]\nState body\n${stateFooter}`)
    expect(labeled).toContain('User:\n[prior state checkpoint]\nLegacy checkpoint body')
    expect(labeled).toContain(`User:\nStub body\n${stubFooter}`)
    expect(labeled).not.toContain('[prior state checkpoint]\nStub body')
  })
})
