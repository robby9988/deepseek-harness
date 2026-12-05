import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session'
import { validateStoredEvents } from '../src/index.ts'
import { meta } from './contract.ts'

it('reopens a Session with removed-feature receipts and preserves its recorded model context', () => {
  const header = meta('retired-features')
  const events: SessionEvent[] = [
    {
      type: 'action-cards/decision', seq: SessionSeq(0), time: 1,
      data: { cardId: brandString<SessionEventMap['action-cards/decision']['cardId']>('old-card'), action: 'create_page', phase: 'done' },
    },
    {
      type: 'session-log-deepseek/delivery-accepted', seq: SessionSeq(1), time: 2,
      data: { sessionId: SessionId('retired-features'), sessionFormatVersion: 4, throughSeq: SessionSeq(0) },
    },
    {
      type: 'user/message', seq: SessionSeq(2), time: 3, surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: 'The requested page was created.' }],
        source: { kind: 'action-cards', through: SessionSeq(0), form: 'notice', summary: 'Historical card status' },
      }),
    },
    {
      type: 'user/message', seq: SessionSeq(3), time: 4, surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: 'All held input was released.' }],
        source: { kind: 'cua-inputs-released', form: 'notice', summary: 'Historical input release' },
      }),
    },
  ]
  const restored = Session.fromRestore(header.id, validateStoredEvents(header, events), header, SessionLogOffset(0), 'detached')
  expect(events.map(event => restored.eventAt(event.seq)?.type)).toEqual(events.map(event => event.type))
  expect(restored.deriveMessages().map(message => message.content)).toEqual([
    [{ type: 'text', text: 'The requested page was created.' }],
    [{ type: 'text', text: 'All held input was released.' }],
  ])
})
