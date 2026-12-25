/**
 * The `sessionUsageLedger` projection unit: route tracking, settlement
 * replacement, retry slots, compaction metering, checkpoint replay, and the
 * service's registration lifecycle through a real projection registry.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, type AssistantStreamRecord, type TokenUsage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { RetryId } from '@deepseek-ai/dsh-llm-retry'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  canonicalHeader,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionInsightsService from '@deepseek-ai/dsh-session-insights'
import {
  classifyUtcPeakSlot,
  promptBand,
  sessionUsageLedgerProjectionDefinition,
  utcDay,
} from '@deepseek-ai/dsh-session-insights/src/ledger-projection.ts'
import { mount } from './harness.ts'

const definition = sessionUsageLedgerProjectionDefinition

const MONDAY_PEAK = Date.UTC(2026, 0, 5, 1, 0, 0)
const MONDAY_OFFPEAK = Date.UTC(2026, 0, 5, 4, 0, 0)
const TUESDAY_PEAK = Date.UTC(2026, 0, 6, 1, 0, 0)

let nextSeq = 0

function usage(inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number): TokenUsage {
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

function usageChunk(time: number, sample: TokenUsage): AssistantStreamRecord {
  return { type: 'chunk', time, chunk: { type: 'usage', usage: sample } }
}

function headerAt(time: number, provider: string, model: string): SessionEvent<'request/header'> {
  return {
    seq: SessionSeq(nextSeq++),
    time,
    type: 'request/header',
    data: { header: canonicalHeader({ config: { provider, model } }), reason: 'change' },
  }
}

function contextAt(time: number, provider: string, model: string): SessionEvent<'request/context'> {
  return { seq: SessionSeq(nextSeq++), time, type: 'request/context', data: { provider, model } }
}

function messageAt(
  time: number,
  turn: number,
  step: number,
  settled?: TokenUsage,
  stream: readonly AssistantStreamRecord[] = [],
): SessionEvent<'assistant/message'> {
  return {
    seq: SessionSeq(nextSeq++),
    time,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: turn,
      step: step,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'mock', model: 'mock' } }),
      stream: [...stream],
      ...(settled === undefined ? {} : { usage: settled }),
    },
  }
}

function attemptAt(time: number, turn: number, step: number, stream: readonly AssistantStreamRecord[]): SessionEvent<'assistant/attempt'> {
  return { seq: SessionSeq(nextSeq++), time, type: 'assistant/attempt', data: { turn, step, stream: [...stream] } }
}

function retryAt(time: number, turn: number, step: number): SessionEvent<'llm/retry-started'> {
  return { seq: SessionSeq(nextSeq++), time, type: 'llm/retry-started', data: { retryId: RetryId('retry-1'), turn, step, retry: 1 } }
}

function summaryAt(
  time: number,
  provider: string,
  model: string,
  shadowedTokenCount: number,
  sample?: TokenUsage,
): SessionEvent<'compaction/summary'> {
  const seq = SessionSeq(nextSeq++)
  return {
    seq,
    time,
    type: 'compaction/summary',
    data: {
      compactionId: CompactionId('compaction-1'),
      summary: [],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(seq - 1) },
      shadowedSeqs: [],
      shadowedTokenCount,
      provider,
      model,
      ...(sample === undefined ? {} : { usage: sample }),
    },
  }
}

function pruneAt(time: number, shadowedTokenCount: number): SessionEvent<'compaction/prune'> {
  const seq = SessionSeq(nextSeq++)
  return {
    seq,
    time,
    type: 'compaction/prune',
    data: { shadowedRange: { start: SessionSeq(0), end: SessionSeq(seq - 1) }, shadowedSeqs: [], shadowedTokenCount },
  }
}

const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: SessionId('ledger'),
  createdAt: 0,
  isSeeded: false,
}

/** The unit's state, taken from `apply`'s explicitly annotated parameter. */
type LedgerState = Parameters<typeof definition.apply>[0]

function fresh(): LedgerState {
  return definition.init(header, SessionLogOffset(0))
}

function fold(events: readonly SessionEvent[]): LedgerState {
  return events.reduce((state, event) => definition.apply(state, event), fresh())
}

function view(state: LedgerState) {
  return definition.wire.viewSchema.parse(definition.wire.view(state))
}

describe('promptBand', () => {
  it('covers every band at its inclusive boundaries', () => {
    expect(promptBand(0)).toBe('le100k')
    expect(promptBand(100_000)).toBe('le100k')
    expect(promptBand(100_001)).toBe('100k_200k')
    expect(promptBand(200_000)).toBe('100k_200k')
    expect(promptBand(200_001)).toBe('200k_272k')
    expect(promptBand(272_000)).toBe('200k_272k')
    expect(promptBand(272_001)).toBe('272k_512k')
    expect(promptBand(512_000)).toBe('272k_512k')
    expect(promptBand(512_001)).toBe('gt512k')
  })
})

describe('classifyUtcPeakSlot', () => {
  it('treats Monday to Friday UTC [1,4) and [6,10) as peak with exact boundaries', () => {
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 0, 59, 59, 999))).toBe('offpeak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 1, 0, 0, 0))).toBe('peak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 3, 59, 59, 999))).toBe('peak')
    expect(classifyUtcPeakSlot(MONDAY_OFFPEAK)).toBe('offpeak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 5, 59, 59, 999))).toBe('offpeak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 6, 0, 0, 0))).toBe('peak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 9, 59, 59, 999))).toBe('peak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 10, 0, 0, 0))).toBe('offpeak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 5, 23, 0, 0, 0))).toBe('offpeak')
  })

  it('is off-peak all day on Saturday and Sunday', () => {
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 3, 2, 0, 0))).toBe('offpeak')
    expect(classifyUtcPeakSlot(Date.UTC(2026, 0, 4, 8, 0, 0))).toBe('offpeak')
  })
})

describe('utcDay', () => {
  it('formats the UTC calendar day across midnight', () => {
    expect(utcDay(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).toBe('2026-12-31')
    expect(utcDay(Date.UTC(2027, 0, 1, 0, 0, 0, 0))).toBe('2027-01-01')
  })
})

describe('sessionUsageLedger fold', () => {
  it('starts empty at stateVersion 2', () => {
    expect(definition.stateVersion).toBe(2)
    expect(fresh()).toEqual({ inheritedEventCount: 0, route: null, buckets: [], compactions: [], lastAttempt: null })
    expect(view(fresh())).toEqual({ buckets: [], compactions: [] })
  })

  it('tracks active route across inherited events while billing only own events at or after inheritedEventCount', () => {
    nextSeq = 0
    const events: SessionEvent[] = [
      headerAt(MONDAY_PEAK, 'deepseek-official', 'deepseek-flash'),
      messageAt(MONDAY_PEAK, 1, 1, usage(1000, 200)),
      retryAt(MONDAY_PEAK, 1, 1),
      attemptAt(MONDAY_PEAK, 1, 2, [usageChunk(MONDAY_PEAK, usage(300, 30))]),
      summaryAt(MONDAY_PEAK, 'deepseek-official', 'deepseek-flash', 500, usage(200, 20)),
      pruneAt(MONDAY_PEAK, 100),
      // Fork cut right here (seq 6 is child's first own event).
      messageAt(MONDAY_PEAK, 2, 1, usage(50, 5)),
      pruneAt(MONDAY_PEAK, 25),
    ]
    let forkedState: Parameters<typeof definition.apply>[0] = definition.init({ ...header, isSeeded: true }, SessionLogOffset(6))
    for (const event of events) forkedState = definition.apply(forkedState, event)
    expect(view(forkedState)).toEqual({
      buckets: [{
        day: '2026-01-05',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        timeSlot: 'peak',
        promptBand: 'le100k',
        uncachedInputTokens: 50,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 1,
      }],
      compactions: [{ day: '2026-01-05', compactionCount: 0, pruneCount: 1, shadowedTokens: 25 }],
    })
  })

  it('returns the same state reference for unrelated events', () => {
    const state = fresh()
    const unrelated: SessionEvent[] = [
      { seq: SessionSeq(nextSeq++), time: MONDAY_PEAK, type: 'turn/start', data: { turn: 1 } },
      { seq: SessionSeq(nextSeq++), time: MONDAY_PEAK, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: SessionSeq(nextSeq++), time: MONDAY_PEAK, type: 'tool/call', data: { turn: 1, step: 1, callId: brandString<ToolCallId>('call-1'), name: 'read', arguments: '{}' } },
      messageAt(MONDAY_PEAK, 1, 1),
    ]
    for (const event of unrelated) expect(definition.apply(state, event)).toBe(state)
  })

  it('tracks the active route from request/header config and request/context', () => {
    const state = fold([
      headerAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash'),
      messageAt(MONDAY_PEAK, 1, 1, usage(10, 2)),
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      messageAt(MONDAY_PEAK, 1, 2, usage(20, 4)),
    ])
    expect(view(state).buckets.map(bucket => [bucket.provider, bucket.model, bucket.requests])).toEqual([
      ['deepseek', 'deepseek-flash', 1],
      ['openai', 'gpt-6-luna', 1],
    ])
  })

  it('ignores a route record that repeats the active route', () => {
    const routed = definition.apply(fresh(), headerAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash'))
    expect(definition.apply(routed, headerAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash'))).toBe(routed)
    expect(definition.apply(routed, contextAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash'))).toBe(routed)
  })

  it('books usage settled before any route record under unknown', () => {
    const state = fold([messageAt(MONDAY_PEAK, 1, 1, usage(10, 2))])
    expect(view(state).buckets).toMatchObject([{ provider: 'unknown', model: 'unknown' }])
  })

  it('reads settlement usage from data.usage or the last usage chunk of the stream', () => {
    const fromData = fold([messageAt(MONDAY_PEAK, 1, 1, usage(10, 2))])
    const fromStream = fold([messageAt(MONDAY_PEAK, 1, 1, undefined, [usageChunk(MONDAY_PEAK, usage(10, 2))])])
    const fromAttempt = fold([attemptAt(MONDAY_PEAK, 1, 1, [usageChunk(MONDAY_PEAK, usage(10, 2))])])
    expect(view(fromStream)).toEqual(view(fromData))
    expect(view(fromAttempt)).toEqual(view(fromData))
    expect(definition.apply(fresh(), messageAt(MONDAY_PEAK, 1, 1))).toEqual(fresh())
  })

  it('prefers data.usage over the streamed sample of the same settlement', () => {
    const state = fold([messageAt(MONDAY_PEAK, 1, 1, usage(30, 3), [usageChunk(MONDAY_PEAK, usage(10, 2))])])
    expect(view(state).buckets).toMatchObject([{ uncachedInputTokens: 30, outputTokens: 3 }])
  })

  it('keys cells by day, route, time slot, and prompt band, and treats absent cache fields as zero', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      messageAt(MONDAY_PEAK, 1, 1, usage(100_001, 5, 0, 0)),
      messageAt(MONDAY_PEAK, 1, 2, usage(50, 5, 40, 10)),
      messageAt(MONDAY_PEAK, 1, 3, usage(50, 5)),
      messageAt(MONDAY_OFFPEAK, 1, 4, usage(50, 5)),
      messageAt(TUESDAY_PEAK, 2, 1, usage(50, 5)),
      contextAt(TUESDAY_PEAK, 'anthropic', 'claude-haiku-5-5'),
      messageAt(TUESDAY_PEAK, 2, 2, usage(50, 5)),
    ])
    expect(view(state).buckets).toEqual([
      { day: '2026-01-05', provider: 'openai', model: 'gpt-6-luna', timeSlot: 'peak', promptBand: '100k_200k',
        uncachedInputTokens: 100_001, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1 },
      { day: '2026-01-05', provider: 'openai', model: 'gpt-6-luna', timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 10, requests: 2 },
      { day: '2026-01-05', provider: 'openai', model: 'gpt-6-luna', timeSlot: 'offpeak', promptBand: 'le100k',
        uncachedInputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1 },
      { day: '2026-01-06', provider: 'openai', model: 'gpt-6-luna', timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1 },
      { day: '2026-01-06', provider: 'anthropic', model: 'claude-haiku-5-5', timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1 },
    ])
  })

  it('books every prompt band of the prompt total (uncached input + cache read + cache write)', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      messageAt(MONDAY_PEAK, 1, 1, usage(100_000, 1, 0, 0)),
      messageAt(MONDAY_PEAK, 1, 2, usage(100_000, 1, 1, 0)),
      messageAt(MONDAY_PEAK, 1, 3, usage(200_000, 1, 0, 1)),
      messageAt(MONDAY_PEAK, 1, 4, usage(272_000, 1, 0, 1)),
      messageAt(MONDAY_PEAK, 1, 5, usage(512_000, 1, 0, 1)),
    ])
    expect(view(state).buckets.map(bucket => bucket.promptBand)).toEqual(['le100k', '100k_200k', '200k_272k', '272k_512k', 'gt512k'])
  })

  it('replaces a streamed sample with the final settlement of the same (turn, step) instead of adding', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      attemptAt(MONDAY_PEAK, 1, 1, [usageChunk(MONDAY_PEAK, usage(90_000, 10))]),
      messageAt(MONDAY_PEAK, 1, 1, usage(150_000, 20)),
    ])
    expect(view(state).buckets).toMatchObject([
      { promptBand: '100k_200k', uncachedInputTokens: 150_000, outputTokens: 20, requests: 1 },
    ])
    expect(state.lastAttempt).toMatchObject({ turn: 1, step: 1, key: { promptBand: '100k_200k' } })
  })

  it('keeps the state reference when a settlement repeats the previous sample', () => {
    const once = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      messageAt(MONDAY_PEAK, 1, 1, usage(50, 5), [usageChunk(MONDAY_PEAK, usage(50, 5))]),
    ])
    expect(definition.apply(once, messageAt(MONDAY_PEAK, 1, 1, usage(50, 5)))).toBe(once)
  })

  it('moves a replaced request out of a cell that keeps its other requests, leaving other cells untouched', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      messageAt(MONDAY_PEAK, 1, 1, usage(50, 5)),
      messageAt(MONDAY_PEAK, 1, 2, usage(150_000, 1)),
      messageAt(MONDAY_PEAK, 1, 3, usage(60, 6)),
      messageAt(MONDAY_PEAK, 1, 3, usage(70, 7)),
    ])
    expect(view(state).buckets).toMatchObject([
      { promptBand: 'le100k', uncachedInputTokens: 120, outputTokens: 12, requests: 2 },
      { promptBand: '100k_200k', uncachedInputTokens: 150_000, outputTokens: 1, requests: 1 },
    ])
  })

  it('closes the replacement slot on llm/retry-started so the retried attempt adds', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      attemptAt(MONDAY_PEAK, 1, 1, [usageChunk(MONDAY_PEAK, usage(100, 10))]),
      retryAt(MONDAY_PEAK, 1, 1),
      messageAt(MONDAY_PEAK, 1, 1, usage(200, 20)),
    ])
    expect(view(state).buckets).toMatchObject([{ uncachedInputTokens: 300, outputTokens: 30, requests: 2 }])
    expect(state.lastAttempt).toMatchObject({ turn: 1, step: 1, tokens: { uncachedInputTokens: 200 } })
  })

  it('ignores llm/retry-started for another (turn, step) or when no settlement is open', () => {
    const empty = fresh()
    expect(definition.apply(empty, retryAt(MONDAY_PEAK, 1, 1))).toBe(empty)
    const settled = fold([contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'), messageAt(MONDAY_PEAK, 1, 1, usage(100, 10))])
    expect(definition.apply(settled, retryAt(MONDAY_PEAK, 1, 2))).toBe(settled)
    expect(definition.apply(settled, retryAt(MONDAY_PEAK, 2, 1))).toBe(settled)
  })

  it('counts compaction summaries and prunes per UTC day with their shadowed tokens', () => {
    const state = fold([
      summaryAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash', 1_200),
      summaryAt(TUESDAY_PEAK, 'deepseek', 'deepseek-flash', 2_400),
      pruneAt(MONDAY_OFFPEAK, 300),
    ])
    expect(view(state).compactions).toEqual([
      { day: '2026-01-05', compactionCount: 1, pruneCount: 1, shadowedTokens: 1_500 },
      { day: '2026-01-06', compactionCount: 1, pruneCount: 0, shadowedTokens: 2_400 },
    ])
  })

  it('books a compaction summary usage under its own summarization route', () => {
    const state = fold([
      contextAt(MONDAY_PEAK, 'openai', 'gpt-6-luna'),
      summaryAt(MONDAY_PEAK, 'deepseek', 'deepseek-flash', 1_200, usage(80_000, 900)),
    ])
    expect(view(state).buckets).toMatchObject([
      { provider: 'deepseek', model: 'deepseek-flash', uncachedInputTokens: 80_000, outputTokens: 900, requests: 1 },
    ])
    expect(view(state).compactions).toMatchObject([{ compactionCount: 1, shadowedTokens: 1_200 }])
    expect(state.lastAttempt).toBeNull()
  })

  it('replays from a JSON checkpoint of the prefix over the suffix to the same state as a whole-log fold', () => {
    const events: SessionEvent[] = [
      headerAt(MONDAY_PEAK, 'deepseek-official', 'deepseek-flash'),
      messageAt(MONDAY_PEAK, 1, 1, usage(10, 2)),
      attemptAt(MONDAY_PEAK, 1, 2, [usageChunk(MONDAY_PEAK, usage(20, 3))]),
      retryAt(MONDAY_PEAK, 1, 2),
      messageAt(MONDAY_PEAK, 1, 2, usage(25, 4)),
      summaryAt(MONDAY_OFFPEAK, 'deepseek-official', 'deepseek-v4-pro', 500, usage(1_000, 100)),
      pruneAt(TUESDAY_PEAK, 50),
      messageAt(TUESDAY_PEAK, 2, 1, usage(30, 5, 10, 2)),
    ]
    const whole = fold(events)
    for (let cut = 0; cut <= events.length; cut++) {
      const checkpoint = definition.stateSchema.parse(JSON.parse(JSON.stringify(fold(events.slice(0, cut)))))
      const resumed = events.slice(cut).reduce((state, event) => definition.apply(state, event), checkpoint)
      expect(resumed).toEqual(whole)
      expect(view(resumed)).toEqual(view(whole))
    }
    expect(view(whole)).toEqual({
      buckets: [
        { day: '2026-01-05', provider: 'deepseek-official', model: 'deepseek-flash', timeSlot: 'peak', promptBand: 'le100k',
          uncachedInputTokens: 55, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 3 },
        { day: '2026-01-05', provider: 'deepseek-official', model: 'deepseek-v4-pro', timeSlot: 'offpeak', promptBand: 'le100k',
          uncachedInputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1 },
        { day: '2026-01-06', provider: 'deepseek-official', model: 'deepseek-flash', timeSlot: 'peak', promptBand: 'le100k',
          uncachedInputTokens: 30, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 2, requests: 1 },
      ],
      compactions: [
        { day: '2026-01-05', compactionCount: 1, pruneCount: 0, shadowedTokens: 500 },
        { day: '2026-01-06', compactionCount: 0, pruneCount: 1, shadowedTokens: 50 },
      ],
    })
  })
})

async function harness(withService: boolean): Promise<{ ctx: Context; session: Session }> {
  const { ctx } = await mount({ service: withService })
  return { ctx, session: ctx.sessions.create(SessionId('ledgered')) }
}

describe('session-insights service registration', () => {
  it('has no sessionUsageLedger key without the service, serves it once mounted, and leaves Session summaries', async () => {
    const { ctx, session } = await harness(false)
    expect('sessionUsageLedger' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    await ctx.plugin(SessionInsightsService, { path: ':memory:' })
    session.append('turn/start', { turn: 1 })
    session.append('request/context', { provider: 'mock', model: 'mock-model' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'mock', model: 'mock-model' } }),
      stream: [],
      usage: usage(12, 3),
    }, { surfaceOp: 'append' })
    const values = ctx.sessionProjections.snapshot(session).values
    expect(values.sessionUsageLedger?.buckets).toMatchObject([
      { provider: 'mock', model: 'mock-model', uncachedInputTokens: 12, outputTokens: 3, requests: 1 },
    ])
    expect(ctx.sessionProjections.summaryKeys().has('sessionUsageLedger')).toBe(false)
    const summary = ctx.sessionProjections.snapshot(session, ctx.sessionProjections.summaryKeys())
    expect('sessionUsageLedger' in summary.values).toBe(false)
    const only = ctx.sessionProjections.snapshot(session, new Set(['sessionUsageLedger']))
    expect(only.values.sessionUsageLedger).toEqual(values.sessionUsageLedger)
    await ctx.fiber.dispose()
  })

  it('drops the key when the service unloads (HMR safety)', async () => {
    const { ctx, session } = await harness(false)
    const fiber = await ctx.plugin(SessionInsightsService, { path: ':memory:' })
    expect('sessionUsageLedger' in ctx.sessionProjections.snapshot(session).values).toBe(true)
    await fiber.dispose()
    expect('sessionUsageLedger' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    await ctx.fiber.dispose()
  })
})
