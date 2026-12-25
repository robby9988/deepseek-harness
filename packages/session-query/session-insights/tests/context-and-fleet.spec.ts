/**
 * The single-session context inspector, the fleet lineage, the contributor
 * seam, and the real Cordis service lifecycle with its disposal cleanup.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ToolCallId, ToolSchema } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import SessionInsightsService from '@deepseek-ai/dsh-session-insights'
import { getFleet } from '@deepseek-ai/dsh-session-insights/src/fleet.ts'
import type { InsightsErrorCode, InsightsExtensionSection } from '@deepseek-ai/dsh-session-insights'
import {
  ALPHA_CWD,
  DEEPSEEK,
  LogBuilder,
  MONDAY,
  NOW,
  UNPRICED,
  TestSessionQueryEngine,
  liveSession,
  mount,
  usage,
} from './harness.ts'

/** A matcher for a typed failure whose code is `code`. */
function failure(code: InsightsErrorCode | 'SESSION_QUERY_CORRUPT_SESSION'): Error {
  return expect.objectContaining({ code }) as Error
}

function sid(id: string): SessionId {
  return brandString<SessionId>(id)
}

const TOOLS: readonly ToolSchema[] = [
  {
    name: 'read_file',
    description: 'Read a file from the workspace',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'grep',
    description: 'Search file contents with a regular expression',
    parameters: { type: 'object', properties: { pattern: { type: 'string' } } },
  },
]

const README = '# README\n\nThis repository is the DeepSeek Harness. '.repeat(6)
const SYSTEM_TEXT = 'You are a terse assistant.'
const USER_TEXT = 'Please summarize the repository README for me'
const ASSISTANT_TEXT = 'Here is the summary.'
const MODEL = { provider: DEEPSEEK.provider, model: DEEPSEEK.model }
const USER_MESSAGE = createUserMessage({ content: [{ type: 'text', text: USER_TEXT }], source: { kind: 'user' } })
const ASSISTANT_MESSAGE = createAssistantMessage({ content: [{ type: 'text', text: ASSISTANT_TEXT }], source: MODEL })
/** Reasoning, a tool call, and text beside each other, the way a model message carries them. */
const RICH_CONTENT: readonly ContentBlock[] = [
  { type: 'reasoning', text: 'Think it through carefully.' },
  { type: 'tool-call', id: brandString<ToolCallId>('rich-call'), name: 'grep', arguments: '{"pattern":"x"}' },
  { type: 'text', text: 'Running it.' },
]

function charsOf(blocks: readonly ContentBlock[]): number {
  return blocks.reduce((total, block) =>
    total + (block.type === 'text' || block.type === 'reasoning' ? block.text.length : JSON.stringify(block).length), 0)
}

/** A log exercising every itemized surface kind, both compactions, tools, and a route capacity. */
function inspectableLog(): LogBuilder {
  return new LogBuilder()
    .header(MONDAY, DEEPSEEK, TOOLS)
    .context(MONDAY, DEEPSEEK, 128_000)
    .system(MONDAY + 1, SYSTEM_TEXT)
    .user(MONDAY + 2, USER_TEXT, 1)
    .step(MONDAY + 3, 1, 1, usage(1200, 300, 400, 100), ASSISTANT_TEXT, { callId: 'call-1', name: 'read_file', result: README })
    .summary(MONDAY + 10_000, 5_000, usage(1000, 100))
    .prune(MONDAY + 20_000, 300)
}

/** Single tool schema heuristic tokens without duplicating the array overhead. */
function toolTokens(tool: ToolSchema): number {
  return Math.ceil(JSON.stringify(tool).length / 4)
}

describe('inspectContext', () => {
  it('itemizes the surface, the system sections, the tool schemas, and the compactions of a cold session', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    const log = inspectableLog()
    persistence.store('cold', log, { cwd: ALPHA_CWD })
    const headerEvent = log.events.find(event => event.type === 'request/header')!
    const result = await ctx.sessionInsights.inspectContext(sid('cold'))
    expect(result).toMatchObject({
      sessionId: 'cold',
      provider: DEEPSEEK.provider,
      model: DEEPSEEK.model,
      pressure: {
        pressureTokens: 1700, projectedTokens: null, contextWindow: 128_000, occupancyPercent: (1700 / 128_000) * 100,
      },
      breakdown: { systemTokens: 11, toolsTokens: estimateToolsTokens(headerEvent.data.header), heuristic: true },
      extensions: [],
    })
    expect(result.systemSections).toEqual([{
      seq: 2, source: null, chars: SYSTEM_TEXT.length, estimatedTokens: 11, preview: SYSTEM_TEXT,
    }])
    expect(result.tools.map(tool => tool.name)).toEqual(['read_file', 'grep'])
    expect(result.tools[0]?.estimatedTokens).toBe(toolTokens(TOOLS[0]!))
    expect(result.compactions).toEqual([
      {
        seq: 9, time: MONDAY + 10_000, kind: 'summary', shadowedTokens: 5_000, summaryChars: 7,
        provider: DEEPSEEK.provider, model: DEEPSEEK.model,
      },
      {
        seq: 10, time: MONDAY + 20_000, kind: 'prune', shadowedTokens: 300, summaryChars: null,
        provider: null, model: null,
      },
    ])
    // Ranking is by tokens then seq: the 41-character prompt outranks the 19-character reply.
    expect(result.largestItems.map(item => [item.seq, item.kind, item.callId, item.label])).toEqual([
      [6, 'tool-result', 'call-1', 'read_file'],
      [3, 'user', null, null],
      [7, 'assistant', null, null],
      [2, 'system', null, null],
    ])
    const toolResult = {
      seq: 6, turn: 1, step: 1, callId: 'call-1', kind: 'tool-result', role: 'tool', label: 'read_file', chars: README.length,
    }
    const toolResultMessage = createToolResultMessage({
      callId: brandString<ToolCallId>('call-1'), content: [{ type: 'text', text: README }], isError: false,
    })
    expect(result.largestItems[0]).toMatchObject({
      ...toolResult, estimatedTokens: estimateMessage(toolResultMessage), preview: README.slice(0, 120) + '…',
    })
    expect(result.largestItems[1]).toMatchObject({
      seq: 3, turn: null, step: null, callId: null, kind: 'user', role: 'user', label: null,
      chars: USER_TEXT.length, estimatedTokens: estimateMessage(USER_MESSAGE),
    })
    expect(result.largestItems[2]).toMatchObject({
      seq: 7, turn: 1, step: 1, callId: null, kind: 'assistant', role: 'assistant', label: null,
      chars: ASSISTANT_TEXT.length, estimatedTokens: estimateMessage(ASSISTANT_MESSAGE),
    })
    expect(result.largestItems[3]).toMatchObject({
      seq: 2, turn: 0, step: 0, callId: null, kind: 'system', role: 'system', label: null,
      chars: SYSTEM_TEXT.length, estimatedTokens: 11,
    })
    const messageTokens = result.largestItems
      .filter(item => item.kind !== 'system')
      .reduce((tokens, item) => tokens + item.estimatedTokens, 0)
    expect(result.breakdown.messageTokens).toBe(messageTokens)
    expect(messageTokens).toBeGreaterThan(0)
    const limited = await ctx.sessionInsights.inspectContext(sid('cold'), { topItemsLimit: 2 })
    expect(limited.largestItems.map(item => item.seq)).toEqual([6, 3])
    await ctx.fiber.dispose()
  })

  it('names each active system section and prices it on its own', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    const sections: readonly (readonly [string, string])[] = [['core', 'You are terse.'], ['skills', 'Use the dsh skills when relevant.']]
    persistence.store('sections', new LogBuilder().header(MONDAY).sectionedSystem(MONDAY + 1, sections))
    const result = await ctx.sessionInsights.inspectContext(sid('sections'))
    expect(result.systemSections).toEqual([
      { seq: 1, source: 'core', chars: 14, estimatedTokens: Math.ceil(14 / 4) + 4, preview: 'You are terse.' },
      { seq: 1, source: 'skills', chars: 33, estimatedTokens: Math.ceil(33 / 4) + 4, preview: 'Use the dsh skills when relevant.' },
    ])
    const systemTokens = result.systemSections.reduce((tokens, section) => tokens + section.estimatedTokens, 0)
    expect(result.breakdown.systemTokens).toBe(systemTokens)
    expect(result.provider).toBe(DEEPSEEK.provider)
    expect(result.pressure).toEqual({ pressureTokens: null, projectedTokens: null, contextWindow: null, occupancyPercent: null })
    expect(result.tools).toEqual([])
    await ctx.fiber.dispose()
  })

  it('reads a live session through the mounted token meter and its context pressure projection', async () => {
    const { ctx } = await mount()
    const log = inspectableLog().header(MONDAY, UNPRICED, TOOLS).context(MONDAY + 100, UNPRICED, 64_000)
    liveSession(ctx, 'live', log, { cwd: ALPHA_CWD })
    const result = await ctx.sessionInsights.inspectContext(sid('live'))
    expect(result).toMatchObject({
      provider: UNPRICED.provider, model: UNPRICED.model, pressure: { pressureTokens: 1700, contextWindow: 64_000 },
    })
    expect(result.pressure.projectedTokens).toBeTypeOf('number')
    expect(result.breakdown.systemTokens).toBe(11)
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    await ctx.sessionInsights.inspectContext(sid('live'))
    expect(readSession).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('falls back to the heuristic estimator when no token meter is mounted', async () => {
    const { ctx } = await mount({ tokenMeter: false })
    liveSession(ctx, 'live', new LogBuilder().header(MONDAY).system(MONDAY + 1, 'You are terse.'))
    const result = await ctx.sessionInsights.inspectContext(sid('live'))
    expect(result.breakdown.systemTokens).toBe(8)
    expect(result.pressure).toEqual({ pressureTokens: null, projectedTokens: null, contextWindow: null, occupancyPercent: null })
    await ctx.fiber.dispose()
  })

  it('rejects an unknown session with the insights not-found code', async () => {
    const { ctx } = await mount()
    await expect(ctx.sessionInsights.inspectContext(sid('missing'))).rejects.toMatchObject(failure('INSIGHTS_SESSION_NOT_FOUND'))
    await expect(ctx.sessionInsights.getFleet(sid('missing'))).rejects.toMatchObject(failure('INSIGHTS_SESSION_NOT_FOUND'))
    await ctx.fiber.dispose()
  })

  it('skips empty surface nodes, labels only matched tool results, ranks ties by seq, and reports other kinds', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    persistence.store('edge', new LogBuilder()
      .header(MONDAY, DEEPSEEK, TOOLS)
      .emptySystem(MONDAY + 1)
      .user(MONDAY + 2, 'same', 1)
      .user(MONDAY + 3, 'same', 1)
      .developerAddition(MONDAY + 4, 1, 1, 'grep')
      .orphanToolResult(MONDAY + 5, 1, 1)
      .emptyAssistant(MONDAY + 6, 1, 1)
      .richAssistant(MONDAY + 7, 1, 1, RICH_CONTENT), { cwd: ALPHA_CWD })
    const result = await ctx.sessionInsights.inspectContext(sid('edge'))
    expect(result.systemSections).toEqual([])
    expect(result.breakdown.systemTokens).toBe(0)
    expect(result.largestItems.map(item => [item.seq, item.kind, item.role, item.callId, item.label, item.turn, item.step])).toEqual([
      [7, 'assistant', 'assistant', null, null, 1, 1],
      [4, 'other', 'developer', null, null, 1, 1],
      [5, 'tool-result', 'tool', 'orphan-call', null, 1, 1],
      [2, 'user', 'user', null, null, null, null],
      [3, 'user', 'user', null, null, null, null],
    ])
    const richMessage = createAssistantMessage({ content: RICH_CONTENT, source: MODEL })
    expect(result.largestItems[0]).toMatchObject({
      chars: charsOf(RICH_CONTENT), estimatedTokens: estimateMessage(richMessage), preview: 'Running it.',
    })
    const additionContent = [{ type: 'tool-addition', toolName: 'grep' }] as const
    const addition = createDeveloperMessage({ source: { kind: 'test' }, content: [...additionContent] })
    expect(result.largestItems[1]).toMatchObject({
      chars: JSON.stringify(additionContent[0]).length, estimatedTokens: estimateMessage(addition), preview: '',
    })
    const total = result.largestItems.reduce((tokens, item) => tokens + item.estimatedTokens, 0)
    expect(result.breakdown.messageTokens).toBe(total)
    // The latest usage is the empty assistant's, read from `data.usage`.
    expect(result.pressure.pressureTokens).toBe(5)
    await ctx.fiber.dispose()
  })

  it('reads the latest usage from the last stream chunk and leaves pressure null without any usage', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    persistence.store('streamed', new LogBuilder().header(MONDAY).streamUsage(MONDAY + 1, 1, 1, usage(9, 1, 2, 3)))
    persistence.store('silent', new LogBuilder().header(MONDAY).richAssistant(MONDAY + 1, 1, 1, RICH_CONTENT))
    expect((await ctx.sessionInsights.inspectContext(sid('streamed'))).pressure.pressureTokens).toBe(14)
    expect((await ctx.sessionInsights.inspectContext(sid('silent'))).pressure.pressureTokens).toBeNull()
    await ctx.fiber.dispose()
  })

  it('accounts for notice blocks as unnamed system sections and reports a message whose sections are all retired as one unattributed prompt', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    const withNotice = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'Core instructions.' }, { type: 'text', text: 'A notice.' }],
      source: { kind: 'system-prompt', sections: [{ name: 'core', state: 'active', order: 0, contentIndex: 0, noticeIndex: [1] }] },
    })
    persistence.store('noticed', new LogBuilder().header(MONDAY).systemMessage(MONDAY + 1, withNotice))
    const result = await ctx.sessionInsights.inspectContext(sid('noticed'))
    expect(result.systemSections).toEqual([
      { seq: 1, source: 'core', chars: 18, estimatedTokens: Math.ceil(18 / 4) + 4, preview: 'Core instructions.' },
      { seq: 1, source: null, chars: 9, estimatedTokens: Math.ceil(9 / 4) + 4, preview: 'A notice.' },
    ])
    expect(result.breakdown.systemTokens).toBe((Math.ceil(18 / 4) + 4) + (Math.ceil(9 / 4) + 4))
    const retired = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'legacy' }],
      source: { kind: 'system-prompt', sections: [{ name: 'old', state: 'retired' }] },
    })
    persistence.store('quiet', new LogBuilder().header(MONDAY).systemMessage(MONDAY + 1, retired))
    expect((await ctx.sessionInsights.inspectContext(sid('quiet'))).systemSections).toEqual([
      { seq: 1, source: null, chars: 6, estimatedTokens: 6, preview: 'legacy' },
    ])
    await ctx.fiber.dispose()
  })

  it('propagates a backend failure from the log read unmapped', async () => {
    const { ctx, persistence } = await mount()
    persistence.store('cold', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    const corrupt = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION')
    vi.spyOn(ctx.sessionQuery, 'readSession').mockRejectedValueOnce(corrupt)
    await expect(ctx.sessionInsights.inspectContext(sid('cold'))).rejects.toMatchObject(failure('SESSION_QUERY_CORRUPT_SESSION'))
    await ctx.fiber.dispose()
  })
})

describe('getFleet', () => {
  it('builds the ancestor chain and the descendant tree with live and cold nodes, and rolls everything up', async () => {
    const grandLedger = {
      buckets: [{
        day: '2026-01-05', provider: DEEPSEEK.provider, model: DEEPSEEK.model, timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 500, requests: 1,
      }],
      compactions: [],
    }
    const grandStats = { turns: 1, steps: 1, llmMs: 1, toolMs: 1, ttftMs: 1, ttftSteps: 1, decodeMs: 1, decodeTokens: 1 }
    const { ctx, persistence } = await mount({
      cache: (meta) => {
        if (meta.id !== sid('grand')) return undefined
        return {
          asOfSeq: 3,
          values: {
            sessionUsageLedger: grandLedger, sessionStats: grandStats, title: 'Grandchild',
            contextPressure: { pressureTokens: 4500, contextWindow: 8000 },
          },
        }
      },
    })
    persistence.store('root', new LogBuilder().header(MONDAY).turn(MONDAY, 1, usage(1000, 200, 3000, 500)), { createdAt: MONDAY })
    persistence.store('child', new LogBuilder().turn(MONDAY, 1, usage(999, 999)), { parentSession: 'root', createdAt: MONDAY + 1 })
    persistence.store('grand', new LogBuilder().turn(MONDAY, 1, usage(1, 1)), { parentSession: 'child', createdAt: MONDAY + 2 })
    const childLog = new LogBuilder().title(MONDAY, 'Child').header(MONDAY, UNPRICED)
      .context(MONDAY, UNPRICED, 32_000).turn(MONDAY, 1, usage(200, 50, 100, 0))
    liveSession(ctx, 'child', childLog, { parentSession: 'root', createdAt: MONDAY + 1 })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')

    const fleet = await ctx.sessionInsights.getFleet(sid('child'))
    expect(readSession).toHaveBeenCalledTimes(1)
    expect(readSession).toHaveBeenCalledWith(sid('root'))
    expect(fleet.targetSessionId).toBe('child')
    expect(fleet.root).toMatchObject({
      sessionId: 'root',
      parentSessionId: null,
      live: false,
      isTarget: false,
      title: null,
      cacheHitRate: 3000 / 4500,
      tokenUsage: { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 500 },
      costSummary: { totalUsd: 0.000558, unpricedRequests: 0 },
    })
    expect(fleet.root.contextPressure).toEqual({
      pressureTokens: 4500, projectedTokens: null, contextWindow: null, occupancyPercent: null,
    })
    // The root's stats fold from its log: one turn, one step whose model wall time spans step/start to the message.
    expect(fleet.root.stats).toEqual({ turns: 1, steps: 1, llmMs: 100, toolMs: 0 })
    const child = fleet.root.children[0]
    expect(child).toMatchObject({
      sessionId: 'child',
      parentSessionId: 'root',
      live: true,
      isTarget: true,
      title: 'Child',
      cacheHitRate: 100 / 300,
      costSummary: { totalUsd: null, unpricedRequests: 1 },
    })
    expect(child?.contextPressure).toMatchObject({ pressureTokens: 300, contextWindow: 32_000 })
    expect(child?.contextPressure.projectedTokens).toBeTypeOf('number')
    const grand = child?.children[0]
    expect(grand).toMatchObject({
      sessionId: 'grand',
      parentSessionId: 'child',
      live: false,
      isTarget: false,
      title: 'Grandchild',
      cacheHitRate: 3000 / 4500,
      contextPressure: { pressureTokens: 4500, projectedTokens: null, contextWindow: 8000, occupancyPercent: 56.25 },
      costSummary: { totalUsd: 0.000558 },
    })
    expect(grand?.children).toEqual([])
    // The cached grandchild ledger mirrors the root's, so both priced nodes contribute the same cost.
    expect(fleet.rollup).toEqual({
      agentCount: 3,
      liveCount: 1,
      tokens: {
        uncachedInputTokens: 2200,
        outputTokens: 450,
        cacheReadTokens: 6100,
        cacheWriteTokens: 1000,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 9300,
        totalTokens: 9750,
        cacheHitRate: 6100 / 9300,
      },
      estimatedCostUsd: 0.000558 * 2,
      unpricedRequests: 1,
      turns: 3,
      steps: 3,
    })
    await ctx.fiber.dispose()
  })

  it('roots the tree at the outermost known ancestor when the parent chain leaves the corpus', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    persistence.store('orphan', new LogBuilder().turn(MONDAY, 1, usage(3, 1)), { parentSession: 'vanished', createdAt: MONDAY })
    persistence.store('leaf', new LogBuilder().turn(MONDAY, 1, usage(1, 1)), { parentSession: 'orphan', createdAt: MONDAY + 1 })
    const fleet = await ctx.sessionInsights.getFleet(sid('orphan'))
    expect(fleet.root).toMatchObject({ sessionId: 'orphan', parentSessionId: 'vanished', isTarget: true })
    expect(fleet.root.children.map(node => node.sessionId)).toEqual(['leaf'])
    expect(fleet.rollup).toMatchObject({ agentCount: 2, liveCount: 0, estimatedCostUsd: null, unpricedRequests: 2 })
    await ctx.fiber.dispose()
  })

  it('folds a live node from its log for the occupancy a missing token meter leaves unprojected', async () => {
    const { ctx } = await mount({ tokenMeter: false })
    const log = new LogBuilder().header(MONDAY).context(MONDAY, DEEPSEEK, 10_000).turn(MONDAY, 1, usage(7, 3))
    liveSession(ctx, 'live', log, { cwd: ALPHA_CWD })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const fleet = await ctx.sessionInsights.getFleet(sid('live'))
    expect(readSession).toHaveBeenCalledTimes(1)
    expect(fleet.root).toMatchObject({
      sessionId: 'live',
      live: true,
      isTarget: true,
      title: null,
      stats: { turns: 1, steps: 1 },
      contextPressure: {
        pressureTokens: 7, projectedTokens: null, contextWindow: 10_000, occupancyPercent: (7 / 10_000) * 100,
      },
    })
    await ctx.fiber.dispose()
  })

  it('folds a live node wholly from its log when the stats and title units are not mounted', async () => {
    const { ctx } = await mount({ tokenMeter: false, stats: false })
    liveSession(ctx, 'live', new LogBuilder().title(MONDAY, 'Folded').turn(MONDAY, 1, usage(7, 3)))
    const fleet = await ctx.sessionInsights.getFleet(sid('live'))
    expect(fleet.root).toMatchObject({ title: 'Folded', stats: { turns: 1, steps: 1 }, contextPressure: { pressureTokens: 7 } })
    await ctx.fiber.dispose()
  })

  it('folds a live node from its log while its occupancy still comes from the mounted token meter', async () => {
    const { ctx } = await mount({ stats: false })
    const log = new LogBuilder().header(MONDAY).context(MONDAY, DEEPSEEK, 40_000).turn(MONDAY, 1, usage(7, 3))
    liveSession(ctx, 'live', log)
    const fleet = await ctx.sessionInsights.getFleet(sid('live'))
    expect(fleet.root).toMatchObject({
      title: null, stats: { turns: 1, steps: 1 }, contextPressure: { pressureTokens: 7, contextWindow: 40_000 },
    })
    expect(fleet.root.contextPressure.projectedTokens).toBeTypeOf('number')
    await ctx.fiber.dispose()
  })

  it('re-folds a cached cold node missing any required unit and preserves long cache writes when complete', async () => {
    const ledger = {
      buckets: [{
        day: '2026-01-05', provider: DEEPSEEK.provider, model: DEEPSEEK.model, timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 10, outputTokens: 1, cacheReadTokens: 20, cacheWriteTokens: 100, cacheWriteLongTokens: 40, requests: 1,
      }],
      compactions: [],
    }
    const stats = { turns: 1, steps: 1, llmMs: 1, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }
    const { ctx, persistence } = await mount({
      cache: (meta) => {
        if (meta.id === sid('partial')) return { asOfSeq: 1, values: { sessionUsageLedger: ledger } }
        if (meta.id === sid('complete')) {
          return {
            asOfSeq: 1,
            values: { sessionUsageLedger: ledger, sessionStats: stats, title: 'Complete', contextPressure: { pressureTokens: 130, contextWindow: 1000 } },
          }
        }
        return undefined
      },
    })
    persistence.store('partial', new LogBuilder().turn(MONDAY, 1, usage(999, 9)))
    persistence.store('complete', new LogBuilder().turn(MONDAY, 1, usage(999, 9)))
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')

    const partialFleet = await ctx.sessionInsights.getFleet(sid('partial'))
    expect(readSession).toHaveBeenCalledWith(sid('partial'))
    expect(partialFleet.root.tokenUsage.uncachedInputTokens).toBe(999)

    readSession.mockClear()
    const completeFleet = await ctx.sessionInsights.getFleet(sid('complete'))
    expect(readSession).not.toHaveBeenCalled()
    expect(completeFleet.rollup.tokens).toMatchObject({
      cacheWriteTokens: 100, cacheWriteLongTokens: 40, totalPromptTokens: 170, totalTokens: 171,
    })

    // Also exercise loadColdNode when persistence is absent and when a cached fleet snapshot is stale.
    const { loadColdNode } = await import('../src/session-facts.ts')
    const entry = persistence.entries.get(sid('complete'))!
    const withoutPersistence = await loadColdNode({
      query: ctx.sessionQuery,
      projections: ctx.sessionProjections,
      ledger: { stateOf: () => { throw new Error('unused') }, readerFor: () => () => { throw new Error('unused') }, dispose: () => Promise.resolve() },
      persistence: undefined,
      cache: ctx.get('sessionProjectionCache'),
    }, entry.header)
    expect(withoutPersistence.pressure.pressureTokens).toBe(130)

    persistence.store('stale-fleet', new LogBuilder().turn(MONDAY, 1, usage(42, 4)), { reportEventCount: true })
    const staleEntry = persistence.entries.get(sid('stale-fleet'))!
    const staleLoad = await loadColdNode({
      query: ctx.sessionQuery,
      projections: ctx.sessionProjections,
      ledger: { stateOf: () => { throw new Error('unused') }, readerFor: () => () => { throw new Error('unused') }, dispose: () => Promise.resolve() },
      persistence,
      cache: {
        cachedSnapshot: () => ({
          asOfSeq: 1,
          values: { sessionUsageLedger: ledger, sessionStats: stats, title: 'Stale', contextPressure: { pressureTokens: 1, contextWindow: 100 } },
        }) as never,
      },
    }, staleEntry.header)
    expect(staleLoad.facts.ledger.buckets[0]?.uncachedInputTokens).toBe(42)
    await ctx.fiber.dispose()
  })

  it('does not double-count inherited events of forked sessions in fleet rollup', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    const parentLog = new LogBuilder().header(MONDAY).turn(MONDAY, 1, usage(1000, 100))
    const inheritedCount = parentLog.events.length
    const childLog = new LogBuilder()
    for (const ev of parentLog.events) childLog.events.push(ev)
    childLog.events.push({ seq: inheritedCount, time: MONDAY + 1_000, type: 'session/end-seed', data: { inherited: true } } as never)
    const childOwn = new LogBuilder().turn(MONDAY + 1_000, 2, usage(300, 30))
    let seq = inheritedCount + 1
    for (const ev of childOwn.events) childLog.events.push({ ...ev, seq: seq++ } as never)
    persistence.store('parent', parentLog, { createdAt: MONDAY })
    persistence.store('child', childLog, {
      parentSession: 'parent',
      createdAt: MONDAY + 1_000,
      inheritedEventCount: inheritedCount,
    })
    const fleet = await ctx.sessionInsights.getFleet(sid('child'))
    expect(fleet.rollup.tokens.uncachedInputTokens).toBe(1300)
    expect(fleet.rollup.tokens.outputTokens).toBe(130)
    expect(fleet.rollup.tokens.totalTokens).toBe(1430)
    await ctx.fiber.dispose()
  })

  it('skips unauthorized ancestors and descendants without reading their logs when authorize is provided', async () => {
    const { ctx, persistence } = await mount({ tokenMeter: false })
    persistence.store('root', new LogBuilder().title(MONDAY, 'Secret Root').turn(MONDAY, 1, usage(500, 50)), { createdAt: MONDAY })
    persistence.store('target', new LogBuilder().title(MONDAY, 'Target').turn(MONDAY, 1, usage(100, 10)), { parentSession: 'root', createdAt: MONDAY + 1 })
    persistence.store('secret-child', new LogBuilder().title(MONDAY, 'Secret Child').turn(MONDAY, 1, usage(400, 40)), { parentSession: 'target', createdAt: MONDAY + 2 })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const fleet = await getFleet({
      query: ctx.sessionQuery,
      sources: {
        query: ctx.sessionQuery,
        projections: ctx.sessionProjections,
        ledger: { stateOf: () => { throw new Error('unused') }, readerFor: () => () => { throw new Error('unused') }, dispose: () => Promise.resolve() },
        persistence,
        cache: undefined,
        sessions: ctx.sessions,
      },
      pricing: { nowMs: NOW, staleAfterDays: 30, overrides: [] },
      authorize: id => id === sid('target'),
    }, sid('target'))
    expect(readSession).toHaveBeenCalledExactlyOnceWith(sid('target'))
    expect(fleet.root.sessionId).toBe('target')
    expect(fleet.root.parentSessionId).toBeNull()
    expect(fleet.root.children).toEqual([])
    expect(fleet.rollup.agentCount).toBe(1)
    expect(fleet.rollup.tokens.uncachedInputTokens).toBe(100)
    await ctx.fiber.dispose()
  })

  it('propagates a backend failure from the lineage trace unmapped', async () => {
    const { ctx } = await mount()
    const corrupt = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION')
    vi.spyOn(ctx.sessionQuery, 'traceSession').mockRejectedValueOnce(corrupt)
    await expect(ctx.sessionInsights.getFleet(sid('live'))).rejects.toMatchObject(failure('SESSION_QUERY_CORRUPT_SESSION'))
    await ctx.fiber.dispose()
  })
})

const section = (id: string, value: string): InsightsExtensionSection => ({
  id,
  title: `Section ${id}`,
  metrics: [{ key: 'k', label: 'K', value, tone: 'neutral' }],
})

describe('contributors', () => {
  it('appends sections in registration order, isolates a failing hook, and disposes idempotently', async () => {
    const { ctx } = await mount()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    liveSession(ctx, 'live', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    const calls: string[] = []
    const disposeSlow = ctx.sessionInsights.registerContributor({
      id: 'slow',
      overview: async (input) => {
        calls.push('slow')
        const metrics = [{ key: 'range', label: 'Range', value: JSON.stringify(input.request.range ?? null) }]
        return [{ ...section('slow', String(input.kpis.requestCount)), metrics }]
      },
      context: async () => [section('slow-context', 'x')],
    })
    ctx.sessionInsights.registerContributor({
      id: 'broken',
      overview: async () => {
        throw new Error('boom')
      },
    })
    ctx.sessionInsights.registerContributor({ id: 'context-only', context: () => [section('ctx', 'y')] })
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW, range: '7d' })
    expect(overview.extensions).toEqual([{ ...section('slow', '1'), metrics: [{ key: 'range', label: 'Range', value: '"7d"' }] }])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('overview contributor "broken" failed')
    const inspected = await ctx.sessionInsights.inspectContext(sid('live'))
    expect(inspected.extensions).toEqual([section('slow-context', 'x'), section('ctx', 'y')])
    disposeSlow()
    disposeSlow()
    const after = await ctx.sessionInsights.inspectContext(sid('live'))
    expect(after.extensions).toEqual([section('ctx', 'y')])
    const duplicate = () => ctx.sessionInsights.registerContributor({ id: 'context-only', context: () => [] })
    expect(duplicate).toThrow(failure('INSIGHTS_DUPLICATE_CONTRIBUTOR'))
    expect(calls).toEqual(['slow'])
    await ctx.fiber.dispose()
  })

  it('isolates a failing context hook too', async () => {
    const { ctx, persistence } = await mount()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    persistence.store('cold', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    ctx.sessionInsights.registerContributor({
      id: 'bad-context',
      context: () => {
        throw new Error('nope')
      },
    })
    const inspected = await ctx.sessionInsights.inspectContext(sid('cold'))
    expect(inspected.extensions).toEqual([])
    expect(warn.mock.calls[0]?.[0]).toContain('context contributor "bad-context" failed')
    await ctx.fiber.dispose()
  })

  it('lets a stale disposer leave a contributor re-registered under the same id in place', async () => {
    const { ctx, persistence } = await mount()
    persistence.store('cold', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    const disposeFirst = ctx.sessionInsights.registerContributor({ id: 'shared', context: () => [section('first', '1')] })
    disposeFirst()
    ctx.sessionInsights.registerContributor({ id: 'shared', context: () => [section('second', '2')] })
    disposeFirst()
    const inspected = await ctx.sessionInsights.inspectContext(sid('cold'))
    expect(inspected.extensions).toEqual([section('second', '2')])
    await ctx.fiber.dispose()
  })
})

describe('service lifecycle', () => {
  async function bare(): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestSessionQueryEngine)
    return ctx
  }

  it('registers the ledger unit with the service, removes it on disposal, and closes the derived index', async () => {
    const ctx = await bare()
    const session = ctx.sessions.create(sid('ledgered'))
    expect('sessionUsageLedger' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    const fiber = await ctx.plugin(SessionInsightsService, { path: ':memory:' })
    session.append('request/context', { provider: 'mock', model: 'mock-model' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'mock', model: 'mock-model' } }),
      stream: [],
      usage: usage(12, 3),
    }, { surfaceOp: 'append' })
    expect(ctx.sessionProjections.snapshot(session).values.sessionUsageLedger?.buckets).toHaveLength(1)
    // The session appended at the real clock, so only an unbounded range sees its request.
    expect((await ctx.sessionInsights.getOverview({ range: 'all' })).kpis.requestCount).toBe(1)
    await fiber.dispose()
    expect(ctx.get('sessionInsights')).toBeUndefined()
    expect('sessionUsageLedger' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    await ctx.fiber.dispose()
  })

  it('recovers corrupted files at startup and clears sticky open failure under first-query', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-insights-'))
    const corrupted = join(dir, 'corrupted.sqlite')
    await writeFile(corrupted, 'not a sqlite database')
    const foreign = join(dir, 'foreign.sqlite')
    const { DatabaseSync } = await import('node:sqlite')
    const other = new DatabaseSync(foreign)
    other.exec('PRAGMA application_id = 12345')
    other.close()
    try {
      const recovered = await bare()
      await recovered.plugin(SessionInsightsService, { path: corrupted })
      expect((await recovered.sessionInsights.getOverview({ nowMs: NOW })).kpis.requestCount).toBe(0)
      await recovered.fiber.dispose()

      const startup = await bare()
      await expect(startup.plugin(SessionInsightsService, { path: foreign })).rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
      await startup.fiber.dispose()

      // Under first-query, a rejected open clears _opening so removing the blocker lets the next query succeed.
      const transient = join(dir, 'transient.sqlite')
      await writeFile(transient, '')
      const other2 = new DatabaseSync(transient)
      other2.exec('PRAGMA application_id = 99999')
      other2.close()
      const lazy = await bare()
      await lazy.plugin(SessionInsightsService, { path: transient, openAt: 'first-query' })
      await expect(lazy.sessionInsights.getOverview({ nowMs: NOW })).rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
      await rm(transient)
      expect((await lazy.sessionInsights.getOverview({ nowMs: NOW })).kpis.requestCount).toBe(0)
      await lazy.fiber.dispose()

      // Disposing while an open is still pending rejection settles cleanly without throwing.
      const pendingCtx = await bare()
      const pendingFiber = await pendingCtx.plugin(SessionInsightsService, { path: foreign, openAt: 'first-query' })
      const failingQuery = pendingCtx.sessionInsights.getOverview({ nowMs: NOW })
      const disposing = pendingFiber.dispose()
      await expect(failingQuery).rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
      await disposing
      await pendingCtx.fiber.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
