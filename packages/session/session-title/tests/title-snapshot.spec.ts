import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionLogOffset, type Session, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import type { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title/types'
import { brandString } from '@deepseek-ai/dsh-brand'

const CONFIG = { fallbackMaxWords: 8, fallbackMaxBytes: 64, maxTitleBytes: 256 }

async function setup(): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionTitleService, CONFIG)
  const session = ctx.sessions.create(brandString<SessionId>('title-snapshot'))
  return { ctx, session }
}

function appendUserMessage(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function restore(ctx: Context, session: Session, rows: Parameters<typeof ctx.sessionProjections.restore>[0]) {
  return ctx.sessionProjections.restore(
    rows,
    session.snapshotEvents(),
    SessionLogOffset(0),
    session.header,
    session.inheritedEventCount,
  )
}

describe('title snapshot projection', () => {
  it('does not read or copy full session history for get() or user-message handling', async () => {
    const { ctx, session } = await setup()
    session.append('turn/start', { turn: 1 })
    appendUserMessage(session, 'Initial prompt')
    ctx.sessionTitle.rename(session, 'Long history title')
    for (let turn = 2; turn <= 2_000; turn++) session.append('turn/start', { turn })
    await new Promise(resolve => setTimeout(resolve, 0))

    const original = session.snapshotEvents.bind(session)
    const copiedLengths: number[] = []
    const spy = vi.spyOn(session, 'snapshotEvents').mockImplementation(() => {
      const events = original()
      copiedLengths.push(events.length)
      return events
    })
    try {
      const snapshot = ctx.sessionTitle.get(session)
      expect(snapshot?.title).toBe('Long history title')
      appendUserMessage(session, 'Later prompt')
      expect(copiedLengths).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the same snapshot reference across unrelated events and updates on session/title', async () => {
    const { ctx, session } = await setup()
    session.append('turn/start', { turn: 1 })
    expect(ctx.sessionTitle.get(session)).toBeUndefined()
    const message = appendUserMessage(session, 'Title source')
    const firstSeq = session.append('session/title', {
      title: 'First snapshot',
      messageSeqs: [message.seq],
      source: { kind: 'fallback' },
    }).seq
    const first = ctx.sessionTitle.get(session)
    expect(first).toMatchObject({
      title: 'First snapshot',
      messageSeqs: [message.seq],
      source: { kind: 'fallback' },
      eventSeq: firstSeq,
    })
    expect(Object.isFrozen(first)).toBe(true)

    session.append('turn/start', { turn: 2 })
    expect(ctx.sessionTitle.get(session)).toBe(first)

    const secondSeq = session.append('session/title', {
      title: 'Second snapshot',
      messageSeqs: [message.seq],
      source: {
        kind: 'provider',
        provider: brandString<SessionTitleProviderId>('title-snapshot-provider'),
        model: { provider: 'aux', model: 'title-model' },
      },
    }).seq
    const second = ctx.sessionTitle.get(session)
    expect(second).not.toBe(first)
    expect(second).toMatchObject({
      title: 'Second snapshot',
      eventSeq: secondSeq,
      source: {
        kind: 'provider',
        provider: brandString<SessionTitleProviderId>('title-snapshot-provider'),
      },
    })
  })

  it('round-trips null and title snapshots through checkpoints and rejects malformed rows', async () => {
    const { ctx, session } = await setup()
    expect(ctx.sessionTitle.get(session)).toBeUndefined()
    const emptyRows = ctx.sessionProjections.checkpoint(session)
    expect(emptyRows.titleSnapshot).toEqual({ ver: 1, seq: -1, val: null })
    const emptyRestored = restore(ctx, session, emptyRows)
    expect(emptyRestored.snapshot.values.title).toBeNull()
    expect(emptyRestored.checkpoint.titleSnapshot).toEqual(emptyRows.titleSnapshot)

    session.append('turn/start', { turn: 1 })
    const message = appendUserMessage(session, 'Logged title source')
    session.append('session/title', {
      title: 'Logged title',
      messageSeqs: [message.seq],
      source: { kind: 'user' },
    })
    const log = session.snapshotEvents()
    const rows = ctx.sessionProjections.checkpoint(session)
    expect(rows.titleSnapshot).toMatchObject({
      ver: 1,
      seq: log.at(-1)?.seq,
      val: { title: 'Logged title', messageSeqs: [message.seq], source: { kind: 'user' } },
    })
    const restored = restore(ctx, session, rows)
    expect(restored.checkpoint.titleSnapshot).toEqual(rows.titleSnapshot)

    const row = rows.titleSnapshot!
    const cachedSnapshot = {
      title: 'Cached provider title',
      messageSeqs: [SessionSeq(message.seq)],
      source: {
        kind: 'provider' as const,
        provider: brandString<SessionTitleProviderId>('cached-provider'),
        model: { provider: 'aux', model: 'title-model' },
      },
      eventSeq: SessionSeq(row.seq),
      updatedAt: 42,
    }
    const cached = restore(ctx, session, {
      titleSnapshot: { ver: 1, seq: row.seq, val: cachedSnapshot },
    })
    expect('titleSnapshot' in cached.snapshot.values).toBe(false)
    expect(cached.checkpoint.titleSnapshot?.val).toEqual(cachedSnapshot)

    const cachedWithoutModel = {
      ...cachedSnapshot,
      title: 'Cached provider title without model',
      source: {
        kind: 'provider' as const,
        provider: brandString<SessionTitleProviderId>('cached-provider'),
      },
    }
    const cachedModelOmitted = restore(ctx, session, {
      titleSnapshot: { ver: 1, seq: row.seq, val: cachedWithoutModel },
    })
    expect(cachedModelOmitted.checkpoint.titleSnapshot?.val).toEqual(cachedWithoutModel)

    expect(() => restore(ctx, session, {
      titleSnapshot: { ver: 1, seq: row.seq, val: { ...cachedSnapshot, title: '' } },
    })).toThrow()
  })
})
