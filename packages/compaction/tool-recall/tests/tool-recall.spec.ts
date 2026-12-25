import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  compactCheckpointSource,
  formatCheckpointFooter,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as toolRecall from '@deepseek-ai/dsh-tool-recall'
import { RecallError } from '@deepseek-ai/dsh-tool-recall'
import { resolveToolRecallConfig } from '@deepseek-ai/dsh-tool-recall/src/config.ts'
import { parseCheckpointSeq } from '@deepseek-ai/dsh-tool-recall/src/recall.ts'

type AttachmentId = Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

function createHarness(config: toolRecall.ToolRecallConfig = {}) {
  const ctx = new Context()
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  new SystemPrompt(ctx, {})
  new ToolsService(ctx)
  const nativeFiber = ctx.plugin(nativeToolRegistry)
  const sqFiber = ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  const recallFiber = ctx.plugin(toolRecall, config)
  return { ctx, ready: Promise.all([nativeFiber, sqFiber, recallFiber]), recallFiber }
}

function execContext(session?: Session): ToolRunContext {
  return {
    callId: brandString<ToolCallId>('recall-call'),
    signal: new AbortController().signal,
    ...session === undefined ? {} : { agent: { session } as Agent },
  } as ToolRunContext
}

function seedTwoHopSession(ctx: Context): {
  session: Session
  stateSummarySeq: SessionSeq
  stubSummarySeq: SessionSeq
  orphanStartSeq: SessionSeq
  userSeq: SessionSeq
} {
  const session = ctx.sessions.create(brandString<SessionId>('recall-two-hop'))
  session.append('turn/start', { turn: 1 })
  const sys = session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('hidden system instruction NEEDLE_SYS'),
  }, { surfaceOp: 'append' })
  const user1 = session.append('user/message', createUserMessage({
    content: [
      { type: 'text', text: '' },
      {
        type: 'image',
        attachment: {
          attachmentId: brandString<AttachmentId>('sha256:' + 'c'.repeat(64)),
          mediaType: 'image/png',
          bytes: 1,
          width: 1,
          height: 1,
        },
      },
      { type: 'text', text: `prefix ${'x'.repeat(20)}\u{1F600}SNIPPET_TARGET\u{1F600}${'y'.repeat(20)} suffix Investigate RARE_TOKEN_IN_STATE and emoji \u{1F600} end.` },
    ],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const assistant1 = session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'hidden reasoning NEEDLE_REASONING' },
        { type: 'tool-call', id: brandString<ToolCallId>('c1'), name: 'read_file', arguments: '{"path":"alpha.ts"}' },
      ],
      source: { provider: 'mock', model: 'm' },
    }),
  }, { surfaceOp: 'append' })
  const tool1 = session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId: brandString<ToolCallId>('c1'),
      content: [{ type: 'text', text: 'Tool output containing SECOND_MATCH and trailing details.' }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })

  const cmp1 = brandString<CompactionId>('cmp-1')
  const start1 = session.append('compaction/start', { compactionId: cmp1, turn: 1 })
  const stateSummary = session.append('compaction/summary', {
    compactionId: cmp1,
    summary: [{ type: 'text', text: 'State summary 1' }],
    shadowedRange: { start: user1.seq, end: tool1.seq },
    shadowedSeqs: [user1.seq, assistant1.seq, tool1.seq],
    shadowedTokenCount: 50,
    provider: 'mock',
    model: 'm',
  })
  const stateFooter = formatCheckpointFooter('state', stateSummary.seq, { start: user1.seq, end: tool1.seq })
  const stateMsg = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Working memory from turn 1\n${stateFooter}` }],
    source: compactCheckpointSource(cmp1),
  }), {
    surfaceOp: { op: 'replace', startSeq: user1.seq, endSeq: tool1.seq },
    sourceEventSeqs: [start1.seq, stateSummary.seq, user1.seq, assistant1.seq, tool1.seq],
  })
  session.append('compaction/end', { compactionId: cmp1, turn: 1 })

  // Second pass folds stateMsg into a stub without a tombstone.
  const user2 = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Follow-up turn message with STUB_ANCHOR' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const cmp2 = brandString<CompactionId>('cmp-2')
  const start2 = session.append('compaction/start', { compactionId: cmp2, turn: 1 })
  const stubSummary = session.append('compaction/summary', {
    compactionId: cmp2,
    summary: [{ type: 'text', text: 'Stub summary' }],
    shadowedRange: { start: stateMsg.seq, end: user2.seq },
    shadowedSeqs: [stateMsg.seq, user2.seq],
    shadowedTokenCount: 40,
    provider: 'mock',
    model: 'm',
  })
  const stubFooter = formatCheckpointFooter('stub', stubSummary.seq, { start: stateMsg.seq, end: user2.seq })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn 1 folded.\nKeywords: STUB_ANCHOR\n${stubFooter}` }],
    source: compactCheckpointSource(cmp2),
  }), {
    surfaceOp: { op: 'replace', startSeq: stateMsg.seq, endSeq: user2.seq },
    sourceEventSeqs: [start2.seq, stubSummary.seq, stateMsg.seq, user2.seq],
  })
  session.append('compaction/end', { compactionId: cmp2, turn: 1 })

  // Add an orphaned compaction/start to verify rejection.
  const orphanStart = session.append('compaction/start', {
    compactionId: brandString<CompactionId>('cmp-orphan'),
    turn: 1,
  })
  expect(sys.seq).toBeGreaterThanOrEqual(0)
  return {
    session,
    stateSummarySeq: stateSummary.seq,
    stubSummarySeq: stubSummary.seq,
    orphanStartSeq: orphanStart.seq,
    userSeq: user1.seq,
  }
}

describe('tool-recall config and parsing', () => {
  it('validates config defaults and rejects unknown keys or invalid bounds', () => {
    expect(resolveToolRecallConfig()).toEqual({
      maxReadChars: 8_000,
      defaultSearchLimit: 10,
      maxSearchLimit: 50,
      snippetContextChars: 160,
    })
    expect(resolveToolRecallConfig({
      maxReadChars: 512,
      defaultSearchLimit: 5,
      maxSearchLimit: 20,
      snippetContextChars: 40,
    })).toEqual({
      maxReadChars: 512,
      defaultSearchLimit: 5,
      maxSearchLimit: 20,
      snippetContextChars: 40,
    })
    expect(() => resolveToolRecallConfig({ extra: 1 } as toolRecall.ToolRecallConfig)).toThrow(RecallError)
    expect(() => resolveToolRecallConfig({ maxReadChars: 100 })).toThrow(RecallError)
    expect(() => resolveToolRecallConfig({ defaultSearchLimit: 0 })).toThrow(RecallError)
    expect(() => resolveToolRecallConfig({ maxSearchLimit: 0 })).toThrow(RecallError)
    expect(() => resolveToolRecallConfig({ snippetContextChars: 10 })).toThrow(RecallError)
    expect(() => resolveToolRecallConfig({ defaultSearchLimit: 20, maxSearchLimit: 10 })).toThrow(RecallError)
  })

  it('parses valid checkpoint ids and rejects malformed or negative ids', () => {
    expect(parseCheckpointSeq('c12')).toBe(SessionSeq(12))
    expect(parseCheckpointSeq(' 7 ')).toBe(SessionSeq(7))
    expect(parseCheckpointSeq(4)).toBe(SessionSeq(4))
    expect(() => parseCheckpointSeq(-1)).toThrow(RecallError)
    expect(() => parseCheckpointSeq(-0)).toThrow(RecallError)
    expect(() => parseCheckpointSeq(1.5)).toThrow(RecallError)
    expect(() => parseCheckpointSeq('c')).toThrow(RecallError)
    expect(() => parseCheckpointSeq('c-2')).toThrow(RecallError)
    expect(() => parseCheckpointSeq('c99999999999999999999999')).toThrow(RecallError)
  })
})

describe('tool-recall plugin', () => {
  it('registers prompt section and tools, supports two-hop read/search, and disposes cleanly', async () => {
    const { ctx, ready, recallFiber } = createHarness({
      maxReadChars: 256,
      defaultSearchLimit: 2,
      maxSearchLimit: 10,
      snippetContextChars: 30,
    })
    await ready

    const readTool = ctx.tools.get('history_read')
    const searchTool = ctx.tools.get('history_search')
    expect(readTool).toBeDefined()
    expect(searchTool).toBeDefined()
    expect(readTool?.isConcurrencySafe?.({ checkpoint: 'c1' })).toBe(true)
    expect(searchTool?.isConcurrencySafe?.({ query: 'foo' })).toBe(true)
    expect(readTool?.presentCall?.({ checkpoint: 'c1' })).toEqual({
      card: 'generic',
      title: 'Read checkpoint history',
      kind: 'read',
      rawInput: { checkpoint: 'c1' },
    })
    expect(searchTool?.presentCall?.({ query: 'foo' })).toEqual({
      card: 'generic',
      title: 'Search checkpoint history',
      kind: 'read',
      rawInput: { query: 'foo' },
    })

    const promptSnapshot = await ctx.systemPrompt.assemble({})
    expect(promptSnapshot.sections.some(s => s.name === 'tool:recall')).toBe(true)

    const { session, stateSummarySeq, stubSummarySeq, orphanStartSeq, userSeq } = seedTwoHopSession(ctx)

    // Stub read shows [prior state checkpoint] and footer verbatim (two-hop chain).
    const stubRead = await readTool!.execute(
      { checkpoint: `c${stubSummarySeq}` },
      execContext(session),
    ) as toolRecall.HistoryReadValue
    expect(stubRead.checkpoint).toBe(`c${stubSummarySeq}`)
    expect(stubRead.transcript).toContain('[prior state checkpoint]')
    expect(stubRead.transcript).toContain(`[state checkpoint c${stateSummarySeq}:`)
    expect(stubRead.truncated).toBe(false)
    expect(stubRead.nextOffset).toBeNull()
    expect(readTool!.output.render({}, JSON.parse(JSON.stringify(stubRead)))).toEqual([
      { type: 'text', text: JSON.stringify(stubRead) },
    ])

    // Pagination + surrogate-pair safety on state checkpoint transcript.
    const fullState = await readTool!.execute(
      { checkpoint: stateSummarySeq },
      execContext(session),
    ) as toolRecall.HistoryReadValue
    const emojiIdx = fullState.transcript.indexOf('\u{1F600}')
    expect(emojiIdx).toBeGreaterThan(0)

    const page1 = await readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, offset: 0, limitChars: emojiIdx + 1 },
      execContext(session),
    ) as toolRecall.HistoryReadValue
    expect(page1.truncated).toBe(true)
    expect(page1.nextOffset).toBe(emojiIdx)
    expect(page1.transcript.endsWith('\uD83D')).toBe(false)

    // Mid-pair offset steps forward cleanly; single-char limit on surrogate pair advances past pair.
    const singlePair = await readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, offset: emojiIdx, limitChars: 1 },
      execContext(session),
    ) as toolRecall.HistoryReadValue
    expect(singlePair.transcript).toBe('\u{1F600}')

    const midPair = await readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, offset: emojiIdx + 1, limitChars: 5 },
      execContext(session),
    ) as toolRecall.HistoryReadValue
    expect(midPair.transcript.startsWith('\uDE00')).toBe(false)

    // Two-hop search finds text ONLY inside the superseded state checkpoint's shadowed span!
    const twoHop = await searchTool!.execute(
      { query: 'rare_token_in_state' },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(twoHop.matched).toBe(1)
    expect(twoHop.truncated).toBe(false)
    expect(twoHop.hits).toHaveLength(1)
    expect(twoHop.hits[0]).toMatchObject({
      checkpoint: `c${stateSummarySeq}`,
      seq: userSeq,
      role: 'user',
    })
    expect(twoHop.hits[0]?.snippet).toContain('RARE_TOKEN_IN_STATE')
    expect(searchTool!.output.render({}, JSON.parse(JSON.stringify(twoHop)))).toEqual([
      { type: 'text', text: JSON.stringify(twoHop) },
    ])

    // Search skips system/message and reasoning blocks.
    const missSys = await searchTool!.execute(
      { query: 'NEEDLE_SYS' },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(missSys.matched).toBe(0)
    expect(missSys.hint).toContain(`c${stateSummarySeq}`)
    expect(missSys.hint).toContain(`c${stubSummarySeq}`)

    const missReasoning = await searchTool!.execute(
      { query: 'NEEDLE_REASONING' },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(missReasoning.matched).toBe(0)

    // Search tool-call and tool/result + truncation when limit=1.
    const toolHit = await searchTool!.execute(
      { query: 'alpha.ts', checkpoint: `c${stateSummarySeq}` },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(toolHit.hits[0]?.role).toBe('assistant')

    const toolResultHit = await searchTool!.execute(
      { query: 'SECOND_MATCH' },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(toolResultHit.hits[0]?.role).toBe('tool')

    // Snippet surrogate boundary safety on emojis immediately flanking a match.
    const emojiSnippet = await searchTool!.execute(
      { query: 'SNIPPET_TARGET' },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(emojiSnippet.hits[0]?.snippet).toContain('SNIPPET_TARGET')
    expect(emojiSnippet.hits[0]?.snippet.startsWith('...\uDE00')).toBe(false)
    expect(emojiSnippet.hits[0]?.snippet.endsWith('\uD83D...')).toBe(false)
    const exactEmojiStart = await searchTool!.execute(
      { query: 'y'.repeat(1) },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(exactEmojiStart.matched).toBeGreaterThanOrEqual(1)

    // Match near the very end triggers snippet left-shift; synthetic exact-boundary emojis cover surrogate guards.
    const { executeHistoryRead, executeHistorySearch } = await import('@deepseek-ai/dsh-tool-recall/src/recall.ts')
    const baseCfg = resolveToolRecallConfig({ maxReadChars: 256, defaultSearchLimit: 10, maxSearchLimit: 50, snippetContextChars: 30 })
    const fakeSys = {
      type: 'system/message' as const,
      seq: SessionSeq(0),
      time: 0,
      data: { turn: 1, step: 1, message: createSystemMessage('sys') },
      surfaceOp: 'append' as const,
    }
    const emptyUser = {
      type: 'user/message' as const,
      seq: SessionSeq(1),
      time: 0,
      data: createUserMessage({ content: [{ type: 'text', text: '' }], source: { kind: 'user' } }),
      surfaceOp: 'append' as const,
    }
    const emptyAsst = {
      type: 'assistant/message' as const,
      seq: SessionSeq(2),
      time: 0,
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'reasoning', text: 'r' }], source: { provider: 'm', model: 'm' } }),
      },
      surfaceOp: 'append' as const,
    }
    const emptyTool = {
      type: 'tool/result' as const,
      seq: SessionSeq(3),
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: brandString<ToolCallId>('tc'), content: [{ type: 'text', text: '' }], isError: false }),
      },
      surfaceOp: 'append' as const,
    }
    // 8 chars padding before 14-char match => start=matchIndex-8; place emoji at [matchIndex-9, matchIndex-8]
    // and [matchIndex+21, matchIndex+22] so start hits low surrogate and end hits between high/low surrogate.
    const emojiEdgeUser = {
      type: 'user/message' as const,
      seq: SessionSeq(4),
      time: 0,
      data: createUserMessage({
        content: [{ type: 'text', text: `${'a'.repeat(10)}\u{1F600}1234567SNIPPET_TARGET1234567\u{1F600}${'b'.repeat(20)}END_ANCHOR` }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append' as const,
    }
    const fakeSummary = {
      type: 'compaction/summary' as const,
      seq: SessionSeq(5),
      time: 0,
      data: {
        compactionId: brandString<CompactionId>('cmp-synth'),
        summary: [{ type: 'text' as const, text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(4) },
        shadowedSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2), SessionSeq(3), SessionSeq(4), SessionSeq(99)],
        shadowedTokenCount: 1,
        provider: 'm',
        model: 'm',
      },
    }
    const fakeCtx = {
      sessionQuery: {
        readSession: () => Promise.resolve({
          session: session.header,
          inheritedEventCount: 0,
          events: [fakeSys, emptyUser, emptyAsst, emptyTool, emojiEdgeUser, fakeSummary],
        }),
      },
    } as never
    const synthRead = await executeHistoryRead(fakeCtx, baseCfg, { checkpoint: 'c5' }, execContext(session))
    expect(synthRead.checkpoint).toBe('c5')
    const edgeHit = await executeHistorySearch(fakeCtx, baseCfg, { query: 'SNIPPET_TARGET' }, execContext(session))
    expect(edgeHit.hits[0]?.snippet.includes('\u{1F600}')).toBe(false)
    const endHit = await executeHistorySearch(fakeCtx, baseCfg, { query: 'END_ANCHOR' }, execContext(session))
    expect(endHit.hits[0]?.snippet).toContain('END_ANCHOR')
    const shortHit = await executeHistorySearch(
      {
        sessionQuery: {
          readSession: () => Promise.resolve({
            session: session.header,
            inheritedEventCount: 0,
            events: [
              {
                type: 'user/message' as const,
                seq: SessionSeq(0),
                time: 0,
                data: createUserMessage({ content: [{ type: 'text', text: 'short ok' }], source: { kind: 'user' } }),
                surfaceOp: 'append' as const,
              },
              {
                type: 'compaction/summary' as const,
                seq: SessionSeq(1),
                time: 0,
                data: {
                  compactionId: brandString<CompactionId>('cmp-short'),
                  summary: [{ type: 'text' as const, text: 's' }],
                  shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
                  shadowedSeqs: [SessionSeq(0)],
                  shadowedTokenCount: 1,
                  provider: 'm',
                  model: 'm',
                },
              },
            ],
          }),
        },
      } as never,
      baseCfg,
      { query: 'short' },
      execContext(session),
    )
    expect(shortHit.hits[0]?.snippet).toBe('short ok')

    const limited = await searchTool!.execute(
      { query: 'turn', limit: 1 },
      execContext(session),
    ) as toolRecall.HistorySearchValue
    expect(limited.hits).toHaveLength(1)
    expect(limited.truncated).toBe(true)

    // Error paths: non-agent caller, orphaned compaction/start, invalid offset/limit/query.
    await expect(readTool!.execute({ checkpoint: `c${stateSummarySeq}` }, execContext())).rejects.toMatchObject({
      code: 'RECALL_AGENT_REQUIRED',
    })
    await expect(searchTool!.execute({ query: 'abc' }, execContext())).rejects.toMatchObject({
      code: 'RECALL_AGENT_REQUIRED',
    })
    await expect(readTool!.execute({ checkpoint: `c${orphanStartSeq}` }, execContext(session))).rejects.toMatchObject({
      code: 'RECALL_CHECKPOINT_NOT_FOUND',
    })
    await expect(readTool!.execute({ checkpoint: 'c999' }, execContext(session))).rejects.toMatchObject({
      code: 'RECALL_CHECKPOINT_NOT_FOUND',
    })
    await expect(readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, offset: -1 },
      execContext(session),
    )).rejects.toMatchObject({ code: 'RECALL_INVALID_ARGS' })
    await expect(readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, limitChars: 0 },
      execContext(session),
    )).rejects.toMatchObject({ code: 'RECALL_INVALID_ARGS' })
    await expect(readTool!.execute(
      { checkpoint: `c${stateSummarySeq}`, offset: 99999 },
      execContext(session),
    )).rejects.toMatchObject({ code: 'RECALL_INVALID_ARGS' })
    await expect(searchTool!.execute({ query: '   ' }, execContext(session))).rejects.toMatchObject({
      code: 'RECALL_INVALID_ARGS',
    })
    await expect(searchTool!.execute({ query: 'x', limit: 0 }, execContext(session))).rejects.toMatchObject({
      code: 'RECALL_INVALID_ARGS',
    })

    // Empty-session zero-match hint reports available: none.
    const emptySession = ctx.sessions.create(brandString<SessionId>('recall-empty'))
    const emptySearch = await searchTool!.execute({ query: 'anything' }, execContext(emptySession)) as toolRecall.HistorySearchValue
    expect(emptySearch.hint).toContain('available: none')

    // Overlapping compaction/summary spans deduplicate scanned events and hits.
    const dupSession = ctx.sessions.create(brandString<SessionId>('recall-dup-spans'))
    dupSession.append('turn/start', { turn: 1 })
    const dupMsg = dupSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Shared span OVERLAP_NEEDLE appears once' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const cmpDupA = brandString<CompactionId>('cmp-dup-a')
    const cmpDupB = brandString<CompactionId>('cmp-dup-b')
    dupSession.append('compaction/summary', {
      compactionId: cmpDupA,
      summary: [{ type: 'text', text: 'First overlap' }],
      shadowedRange: { start: dupMsg.seq, end: dupMsg.seq },
      shadowedSeqs: [dupMsg.seq],
      shadowedTokenCount: 10,
      provider: 'mock',
      model: 'm',
    })
    dupSession.append('compaction/summary', {
      compactionId: cmpDupB,
      summary: [{ type: 'text', text: 'Second overlap' }],
      shadowedRange: { start: dupMsg.seq, end: dupMsg.seq },
      shadowedSeqs: [dupMsg.seq],
      shadowedTokenCount: 10,
      provider: 'mock',
      model: 'm',
    })
    const dupSearch = await searchTool!.execute({ query: 'OVERLAP_NEEDLE' }, execContext(dupSession)) as toolRecall.HistorySearchValue
    expect(dupSearch.scannedCheckpoints).toBe(2)
    expect(dupSearch.scannedEvents).toBe(1)
    expect(dupSearch.matched).toBe(1)

    // Dispose unregisters both tools and prompt section (HMR safety).
    await (await recallFiber).dispose()
    expect(ctx.tools.get('history_read')).toBeUndefined()
    expect(ctx.tools.get('history_search')).toBeUndefined()
  })
})
