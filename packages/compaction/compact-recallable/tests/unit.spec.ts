import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import {
  compactCheckpointSource,
  formatCheckpointFooter,
} from '@deepseek-ai/dsh-compaction'
import LlmRuntime, {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  type ContentBlock,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from '@deepseek-ai/dsh-compact-recallable/src/config.ts'
import {
  inspectCheckpointPrefix,
  isRecallOnlyChunk,
  planChunks,
  selectRecallableRange,
} from '@deepseek-ai/dsh-compact-recallable/src/planner.ts'
import {
  recallableCompactionProjectionDefinition,
  type RecallableCompactionState,
} from '@deepseek-ai/dsh-compact-recallable/src/projection.ts'
import {
  attachCheckpointFooter,
  buildCodeOnlyStubBody,
  buildStateMessages,
  buildStubMessages,
  runSummaryCall,
  STATE_PREAMBLE,
  STUB_PREAMBLE,
  summaryBlocksToText,
} from '@deepseek-ai/dsh-compact-recallable/src/summarizer.ts'
import type { RecallableCompactionConfig } from '@deepseek-ai/dsh-compact-recallable'

const MODEL = 'mock-model'
const CMP_ID = brandString<CompactionId>('cmp-unit')
type AttachmentId = Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

function foldEvents(_session: Session, events: readonly SessionEvent[]): RecallableCompactionState {
  let state = recallableCompactionProjectionDefinition.init()
  for (const event of events) {
    state = recallableCompactionProjectionDefinition.apply(state, event)
  }
  return state
}

class ScriptedAdapter extends LlmAdapter {
  chunks: StreamChunk[] = [{ type: 'finish', reason: { kind: 'stop' } }]
  lastOptions: Parameters<LlmAdapter['stream']>[0] | undefined

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100_000 } })
  }

  override async * stream(options: Parameters<LlmAdapter['stream']>[0]): AsyncIterable<StreamChunk> {
    this.lastOptions = options
    for (const chunk of this.chunks) yield chunk
  }
}

describe('compact-recallable config', () => {
  it('resolves defaults and merges exact model overrides', () => {
    const resolved = resolveConfig({
      retainTokens: 100,
      modelPolicies: [
        {
          provider: 'p',
          model: 'm',
          headroomTokens: 512,
          chunkTokens: 1024,
          stubTokens: 128,
          stateMaxTokens: 512,
          recentStubsContext: 1,
          summarizationProvider: 'sp',
          summarizationModel: 'sm',
          compactionRetries: 2,
          maxOverflowRetries: 0,
        },
        {
          provider: 'p',
          model: 'm2',
          retainRatio: 0.2,
          headroomTokens: 512,
          maxTokens: 1024,
          thresholdRatio: 0.9,
        },
        {
          provider: 'p',
          model: 'm3',
        },
      ],
      auto: false,
    })
    expect(resolved.chunkTokens).toBe(8_000)
    expect(resolved.stubTokens).toBe(250)
    expect(resolved.stateMaxTokens).toBe(2_048)
    expect(resolved.recentStubsContext).toBe(2)
    expect(resolved.auto).toBe(false)

    const target = resolveTargetPolicy(resolved, { provider: 'p', model: 'm' })
    expect(target.maxTokens).toBe(512)
    expect(target.chunkTokens).toBe(1024)
    expect(target.stubTokens).toBe(128)
    expect(target.stateMaxTokens).toBe(512)
    expect(target.recentStubsContext).toBe(1)
    expect(target.summarizationProvider).toBe('sp')

    const spec = resolveCompactSpec(target, 4_000, 100)
    expect(spec.thresholdTokens).toBe(3_200)
    expect(spec.retainTokens).toBe(100)

    const ratioTarget = resolveTargetPolicy(resolveConfig(), { provider: 'other', model: 'other' })
    const ratioSpec = resolveCompactSpec(ratioTarget, 100_000, 0)
    expect(ratioSpec.retainTokens).toBe(16_000)
  })

  it('rejects invalid keys, budgets, ratios, pairs, and duplicates', () => {
    expect(() => resolveConfig({ bogus: true } as RecallableCompactionConfig)).toThrow('unknown key')
    expect(() => resolveConfig({ auto: 'yes' as never })).toThrow('boolean')
    expect(() => resolveConfig({ thresholdRatio: 0 })).toThrow('in (0, 1]')
    expect(() => resolveConfig({ headroomTokens: -1 })).toThrow('integer >= 0')
    expect(() => resolveConfig({ retainRatio: 0.9, thresholdRatio: 0.8 })).toThrow('must be less than')
    expect(() => resolveConfig({ retainRatio: 0.2, retainTokens: 100 })).toThrow('mutually exclusive')
    expect(() => resolveConfig({ maxTokens: 0 })).toThrow('positive integer')
    expect(() => resolveConfig({ compactionRetries: -1 })).toThrow('integer >= 0')
    expect(() => resolveConfig({ maxOverflowRetries: -1 })).toThrow('integer >= 0')
    expect(() => resolveConfig({ chunkTokens: 100 })).toThrow('integer >= 256')
    expect(() => resolveConfig({ stubTokens: 32 })).toThrow('integer >= 64')
    expect(() => resolveConfig({ stateMaxTokens: 64 })).toThrow('integer >= 128')
    expect(() => resolveConfig({ recentStubsContext: -1 })).toThrow('integer >= 0')
    expect(() => resolveConfig({ chunkTokens: 256, stubTokens: 200 })).toThrow('>= stubTokens * 2')
    expect(() => resolveConfig({ chunkTokens: 500, stubTokens: 200 })).toThrow('<= 0.25')
    expect(() => resolveConfig({ summarizationProvider: 123 as never })).toThrow('must be a string')
    expect(() => resolveConfig({ summarizationModel: 123 as never })).toThrow('must be a string')
    expect(() => resolveConfig({ summarizationProvider: 'p' })).toThrow('must be set together')
    expect(() => resolveConfig({ summarizationProvider: 'p', summarizationModel: '' })).toThrow('must be set together')
    expect(() => resolveConfig({ modelPolicies: 'bad' as never })).toThrow('must be an array')
    expect(() => resolveConfig({ modelPolicies: [null as never] })).toThrow('must be an object')
    expect(() => resolveConfig({ modelPolicies: [{ provider: '', model: 'm' }] })).toThrow('non-empty string')
    expect(() => resolveConfig({
      modelPolicies: [
        { provider: 'p', model: 'm' },
        { provider: 'p', model: 'm' },
      ],
    })).toThrow('duplicate model policy')
    expect(() => resolveConfig({ headroomTokens: 0 })).toThrow('positive integer')

    const base = resolveTargetPolicy(resolveConfig({ headroomTokens: 500, retainTokens: 600 }), {
      provider: 'p',
      model: 'm',
    })
    expect(() => resolveCompactSpec(base, 0, 0)).toThrow(TargetPressureConfigError)
    expect(() => resolveCompactSpec(base, 1000, -1)).toThrow(TargetPressureConfigError)
    expect(() => resolveCompactSpec(base, 500, 500)).toThrow(TargetPressureConfigError)
    expect(() => resolveCompactSpec(base, 500, 100)).toThrow(TargetPressureConfigError)
    expect(() => resolveCompactSpec(base, 1000, 0)).toThrow(TargetPressureConfigError)
  })
})

describe('compact-recallable projection', () => {
  it('folds turn state, routes, system head, legacy checkpoints, and preserves references on ignored events', () => {
    const ctx = new Context()
    new SessionStore(ctx)
    const session = ctx.sessions.create(brandString<SessionId>('proj-test'))
    const log: SessionEvent[] = []
    let state = recallableCompactionProjectionDefinition.init()

    const push = (event: SessionEvent): boolean => {
      const next = recallableCompactionProjectionDefinition.apply(state, event)
      const changed = next !== state
      state = next
      log.push(event)
      return changed
    }

    // Ignored event returns identical reference.
    expect(push(session.append('step/start', { turn: 1, step: 1 }))).toBe(false)
    expect(push(session.append('turn/start', { turn: 1 }))).toBe(true)
    expect(state.openTurn).toBe(1)
    expect(state.pendingTurnStart).toBe(true)

    const sys = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('sys'),
    }, { surfaceOp: 'append' })
    expect(push(sys)).toBe(true)
    expect(state.systemHeadSeq).toBe(sys.seq)
    // System head keeps pendingTurnStart true until first non-system append.
    expect(state.pendingTurnStart).toBe(true)

    // System head replaced in-place by another system/message updates systemHeadSeq.
    const sys2 = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('sys-updated'),
    }, { surfaceOp: { op: 'replace', startSeq: sys.seq, endSeq: sys.seq }, sourceEventSeqs: [sys.seq] })
    expect(push(sys2)).toBe(true)
    expect(state.systemHeadSeq).toBe(sys2.seq)

    // Third system/message append does not change surface head or turnStartSeqs.
    const sys3 = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('sys-extra'),
    }, { surfaceOp: 'append' })
    expect(push(sys3)).toBe(false)

    // Developer message records turn start seq.
    const dev = session.append('developer/message', {
      turn: 1,
      step: 1,
      message: createDeveloperMessage({ content: [{ type: 'text', text: 'dev' }], source: { kind: 'user' } }),
    }, { surfaceOp: 'append' })
    expect(push(dev)).toBe(true)
    expect(state.turnStartSeqs).toEqual([dev.seq])
    expect(state.pendingTurnStart).toBe(false)

    // Subsequent user/message leaves surface tracking unchanged.
    const u1 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(push(u1)).toBe(false)

    // First assistant message sets answeredRoute; second with same route returns identical state.
    const a1 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { provider: 'p1', model: 'm1' },
      }),
    }, { surfaceOp: 'append' })
    expect(push(a1)).toBe(true)
    expect(state.answeredRoute).toEqual({ provider: 'p1', model: 'm1' })

    const a2 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'again' }],
        source: { provider: 'p1', model: 'm1' },
      }),
    }, { surfaceOp: 'append' })
    expect(push(a2)).toBe(false)

    // Tool result without surface change returns same reference.
    const tr = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('c1'),
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    expect(push(tr)).toBe(false)

    // Compaction lifecycle with legacy checkpoint (no footer) + sourceCommandId.
    const start = session.append('compaction/start', {
      compactionId: CMP_ID,
      sourceCommandId: brandString<CommandId>('cmd-1'),
      turn: 1,
    })
    expect(push(start)).toBe(true)
    expect(state.unmatchedCompaction?.sourceCommandId).toBe('cmd-1')
    const sum = session.append('compaction/summary', {
      compactionId: CMP_ID,
      summary: [{ type: 'text', text: 'legacy body' }],
      shadowedRange: { start: u1.seq, end: u1.seq },
      shadowedSeqs: [u1.seq],
      shadowedTokenCount: 10,
      provider: 'p1',
      model: 'm1',
    })
    expect(push(sum)).toBe(true)
    const legacy = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'legacy body without footer' }],
      source: compactCheckpointSource(CMP_ID),
    }), {
      surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq },
      sourceEventSeqs: [start.seq, sum.seq, u1.seq],
    })
    expect(push(legacy)).toBe(true)
    expect(state.latestStateSummarySeq).toBe(sum.seq)
    expect(state.replacementCheckpoints[String(legacy.seq)]?.kind).toBe('legacy')
    expect(push(session.append('compaction/end', { compactionId: CMP_ID, turn: 1 }))).toBe(true)
    expect(state.unmatchedCompaction).toBeNull()

    // Checkpoint with stub footer and no preceding compaction/summary entry in state still registers.
    const orphanStubFooter = formatCheckpointFooter('stub', SessionSeq(99), {
      start: SessionSeq(1),
      end: SessionSeq(2),
    })
    const stubMsg = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Stub\nKeywords: k1\n${orphanStubFooter}` }],
      source: compactCheckpointSource(CMP_ID),
    }), { surfaceOp: 'append' })
    expect(push(stubMsg)).toBe(true)
    expect(state.checkpoints['99']?.keywordLine).toBe('Keywords: k1')

    // Legacy checkpoint with no pendingSummarySeq uses its own seq.
    const orphanLegacy = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'orphan legacy' }],
      source: compactCheckpointSource(CMP_ID),
    }), { surfaceOp: 'append' })
    expect(push(orphanLegacy)).toBe(true)
    expect(state.replacementCheckpoints[String(orphanLegacy.seq)]).toEqual({
      kind: 'legacy',
      summarySeq: orphanLegacy.seq,
    })

    // session/end-seed and turn/end update markers.
    const seed = session.append('session/end-seed', { inherited: true })
    expect(push(seed)).toBe(true)
    expect(state.latestEndSeedSeq).toBe(seed.seq)
    expect(push(session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))).toBe(true)
    expect(state.openTurn).toBeNull()

    // Non-system surface event at index 0 sets hasSurfaceEvent=true and systemHeadSeq=null.
    const nonSysState = recallableCompactionProjectionDefinition.apply(
      recallableCompactionProjectionDefinition.init(),
      {
        type: 'user/message',
        seq: SessionSeq(0),
        time: Date.now(),
        data: createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
    )
    expect(nonSysState.hasSurfaceEvent).toBe(true)
    expect(nonSysState.systemHeadSeq).toBeNull()

    // Legacy checkpoint with pendingSummarySeq pointing to an absent summary entry still links cleanly.
    const missingPending = recallableCompactionProjectionDefinition.apply(
      { ...state, pendingSummarySeq: 777 },
      {
        type: 'user/message',
        seq: SessionSeq(201),
        time: Date.now(),
        data: createUserMessage({
          content: [{ type: 'text', text: 'legacy no record' }],
          source: compactCheckpointSource(CMP_ID),
        }),
        surfaceOp: 'append',
      },
    )
    expect(missingPending.latestStateSummarySeq).toBe(777)

    // Synthetic non-system replace over systemHead clears systemHeadSeq (Session.append forbids this live).
    const nextAfterSys = recallableCompactionProjectionDefinition.apply(state, {
      type: 'user/message',
      seq: SessionSeq(200),
      time: Date.now(),
      data: createUserMessage({ content: [{ type: 'text', text: 'replaced head' }], source: { kind: 'user' } }),
      surfaceOp: { op: 'replace', startSeq: sys2.seq, endSeq: sys2.seq },
      sourceEventSeqs: [sys2.seq],
    })
    expect(nextAfterSys.systemHeadSeq).toBeNull()
    expect(log.length).toBeGreaterThan(0)
  })
})

describe('compact-recallable planner', () => {
  it('handles empty surfaces, mismatched token-meter snapshots, recall-only checks, and chunk cuts', () => {
    const ctx = new Context()
    new SessionStore(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)

    const empty = ctx.sessions.create(brandString<SessionId>('plan-empty'))
    const emptyState = foldEvents(empty, [])
    expect(inspectCheckpointPrefix([], emptyState)).toEqual({
      firstIdx: 0,
      compactableStartIdx: 0,
      committedStubs: [],
      surfaceStateSeq: null,
      hasCommittedStubWithoutState: false,
    })
    expect(selectRecallableRange(empty, ctx.tokenMeter.measure(empty), 100, emptyState)).toBeNull()

    // Non-empty session with recall-only turn, prose turn, and unbalanced tool pair.
    const session = ctx.sessions.create(brandString<SessionId>('plan-chunks'))
    const events: SessionEvent[] = []
    events.push(session.append('turn/start', { turn: 1 }))
    const sys = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('sys'),
    }, { surfaceOp: 'append' })
    events.push(sys)
    // Pure recall-only assistant/tool pair.
    events.push(session.append('step/start', { turn: 1, step: 1 }))
    const recallAsst = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: '   ' },
          { type: 'tool-call', id: brandString<ToolCallId>('rc-1'), name: 'history_read', arguments: '{"checkpoint":"c1"}' },
        ],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    events.push(recallAsst)
    const recallRes = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('rc-1'),
        content: [{ type: 'text', text: 'x'.repeat(800) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    events.push(recallRes)
    events.push(session.append('step/end', { turn: 1, step: 1 }))

    const eventsBySeq = new Map(events.map(e => [e.seq, e]))
    expect(isRecallOnlyChunk(eventsBySeq, [recallAsst.seq, recallRes.seq], null)).toBe(true)
    expect(isRecallOnlyChunk(eventsBySeq, [SessionSeq(999)], null)).toBe(false)

    // Add prose + non-recall tool + orphan tool result checks.
    events.push(session.append('step/start', { turn: 1, step: 2 }))
    const proseAsst = session.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'visible prose' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    events.push(proseAsst)
    eventsBySeq.set(proseAsst.seq, proseAsst)
    expect(isRecallOnlyChunk(eventsBySeq, [proseAsst.seq], null)).toBe(false)

    const noToolAsst = session.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: 'only reasoning' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    events.push(noToolAsst)
    eventsBySeq.set(noToolAsst.seq, noToolAsst)
    expect(isRecallOnlyChunk(eventsBySeq, [noToolAsst.seq], null)).toBe(false)
    events.push(session.append('step/end', { turn: 1, step: 2 }))

    const orphanSession = ctx.sessions.create(brandString<SessionId>('plan-orphan'))
    const orphanRes = orphanSession.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('missing'),
        content: [{ type: 'text', text: 'y' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    expect(isRecallOnlyChunk(new Map([[orphanRes.seq, orphanRes]]), [orphanRes.seq], null)).toBe(false)

    const stateOnly = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'state text' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    events.push(stateOnly)
    eventsBySeq.set(stateOnly.seq, stateOnly)
    expect(isRecallOnlyChunk(eventsBySeq, [stateOnly.seq], null)).toBe(false)
    expect(isRecallOnlyChunk(eventsBySeq, [stateOnly.seq], stateOnly.seq)).toBe(false)

    // Add another user message to test turn boundary snapping and tail retention.
    events.push(session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    events.push(session.append('turn/start', { turn: 2 }))
    const u2 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'turn 2 '.repeat(200) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    events.push(u2)
    eventsBySeq.set(u2.seq, u2)
    const u3 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail '.repeat(40) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    events.push(u3)
    eventsBySeq.set(u3.seq, u3)

    const state = foldEvents(session, events)
    const measurement = ctx.tokenMeter.measure(session)
    // Mismatched surface throws explicitly.
    expect(() => selectRecallableRange(empty, measurement, 0, state)).toThrow('does not match')
    // Retain budget larger than entire surface yields null.
    expect(selectRecallableRange(session, measurement, 999_999, state)).toBeNull()

    const range = selectRecallableRange(session, measurement, 10, state)
    expect(range).not.toBeNull()
    const plan = planChunks(session, range!, measurement, state, eventsBySeq, 256)
    expect(plan.stubChunks.length).toBeGreaterThanOrEqual(1)
    expect(plan.stateSlice.shadowedSeqs.length).toBeGreaterThanOrEqual(1)
    // When chunkTokens is huge, emits 0 stubs and 1 stateSlice.
    const singlePlan = planChunks(session, range!, measurement, state, eventsBySeq, 100_000)
    expect(singlePlan.stubChunks).toEqual([])
    expect(singlePlan.stateSlice.shadowedSeqs).toEqual(range!.shadowedSeqs)

    // Only system head + frozen stub leaves compactableStartIdx >= pricedNodes.length -> null.
    const onlyStub = ctx.sessions.create(brandString<SessionId>('plan-only-stub'))
    onlyStub.append('turn/start', { turn: 1 })
    const osSys = onlyStub.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('sys'),
    }, { surfaceOp: 'append' })
    const osStubFooter = formatCheckpointFooter('stub', SessionSeq(50), { start: SessionSeq(1), end: SessionSeq(1) })
    const osStub = onlyStub.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Stub\n${osStubFooter}` }],
      source: compactCheckpointSource(CMP_ID),
    }), { surfaceOp: 'append' })
    const osState = foldEvents(onlyStub, [osSys, osStub])
    expect(selectRecallableRange(onlyStub, ctx.tokenMeter.measure(onlyStub), 0, osState)).toBeNull()

    // Two turn-boundary candidates inside [0.5x, 1.25x] chunkTokens pick the closest one.
    const turnSnap = ctx.sessions.create(brandString<SessionId>('plan-turn-snap'))
    const tsEvents: SessionEvent[] = []
    tsEvents.push(turnSnap.append('turn/start', { turn: 1 }))
    tsEvents.push(turnSnap.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'a'.repeat(780) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    tsEvents.push(turnSnap.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    tsEvents.push(turnSnap.append('turn/start', { turn: 2 }))
    tsEvents.push(turnSnap.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'b'.repeat(240) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    tsEvents.push(turnSnap.append('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    tsEvents.push(turnSnap.append('turn/start', { turn: 3 }))
    tsEvents.push(turnSnap.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'c'.repeat(800) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    tsEvents.push(turnSnap.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    const tsState = foldEvents(turnSnap, tsEvents)
    const tsMeter = ctx.tokenMeter.measure(turnSnap)
    const tsRange = selectRecallableRange(turnSnap, tsMeter, 0, tsState)
    const tsPlan = planChunks(
      turnSnap,
      tsRange!,
      tsMeter,
      tsState,
      new Map(tsEvents.map(e => [e.seq, e])),
      220,
    )
    expect(tsPlan.stubChunks.length).toBeGreaterThanOrEqual(1)

    // Unbalanced single-call/result span exceeding chunkTokens falls back cleanly when no interior cut exists.
    const unbalSession = ctx.sessions.create(brandString<SessionId>('plan-unbal'))
    const unbalEvents: SessionEvent[] = []
    unbalEvents.push(unbalSession.append('turn/start', { turn: 1 }))
    unbalEvents.push(unbalSession.append('step/start', { turn: 1, step: 1 }))
    const callA = unbalSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('u1'), name: 'read', arguments: 'a'.repeat(1200) }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    const resA = unbalSession.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('u1'),
        content: [{ type: 'text', text: 'b'.repeat(1200) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const tailU = unbalSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    unbalEvents.push(callA, resA, tailU)
    const unbalState = foldEvents(unbalSession, unbalEvents)
    const unbalMeter = ctx.tokenMeter.measure(unbalSession)
    const unbalRange = selectRecallableRange(unbalSession, unbalMeter, 0, unbalState)
    expect(unbalRange).not.toBeNull()
    const unbalMap = new Map(unbalEvents.map(e => [e.seq, e]))
    const unbalPlan = planChunks(unbalSession, unbalRange!, unbalMeter, unbalState, unbalMap, 200)
    expect(unbalPlan.stubChunks).toEqual([])
    expect(unbalPlan.stateSlice.shadowedSeqs).toEqual([callA.seq, resA.seq])

    // Unbalanced forward-snap: small tool call + huge tool result before a trailing user message inside range.
    const fwdSession = ctx.sessions.create(brandString<SessionId>('plan-fwd'))
    const fwdEvents: SessionEvent[] = []
    fwdEvents.push(fwdSession.append('turn/start', { turn: 1 }))
    fwdEvents.push(fwdSession.append('step/start', { turn: 1, step: 1 }))
    const fc = fwdSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'tool-call', id: brandString<ToolCallId>('f1'), name: 'read', arguments: '{}' },
          { type: 'tool-call', id: brandString<ToolCallId>('f2'), name: 'read', arguments: '{}' },
        ],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    const fr = fwdSession.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('f1'),
        content: [{ type: 'text', text: 'c'.repeat(1200) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const fr2 = fwdSession.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('f2'),
        content: [{ type: 'text', text: 'd'.repeat(1200) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const fm = fwdSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'middle '.repeat(100) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const ft = fwdSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    fwdEvents.push(fc, fr, fr2, fm, ft)
    const fwdState = foldEvents(fwdSession, fwdEvents)
    const fwdMeter = ctx.tokenMeter.measure(fwdSession)
    const fwdRange = selectRecallableRange(fwdSession, fwdMeter, 0, fwdState)
    const fwdPlan = planChunks(
      fwdSession,
      fwdRange!,
      fwdMeter,
      fwdState,
      new Map(fwdEvents.map(e => [e.seq, e])),
      100,
    )
    expect(fwdPlan.stubChunks[0]?.shadowedSeqs).toEqual([fc.seq, fr.seq, fr2.seq])
    expect(fwdPlan.stateSlice.shadowedSeqs).toEqual([fm.seq])

    // Backward-snap into an earlier balanced node when rawEnd lands mid-pair.
    const backSession = ctx.sessions.create(brandString<SessionId>('plan-back'))
    const backEvents: SessionEvent[] = []
    backEvents.push(backSession.append('turn/start', { turn: 1 }))
    const bu = backSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'a'.repeat(400) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    backEvents.push(backSession.append('step/start', { turn: 1, step: 1 }))
    const bc = backSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('b1'), name: 'read', arguments: 'x'.repeat(200) }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    const br = backSession.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('b1'),
        content: [{ type: 'text', text: 'y'.repeat(1200) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const bt = backSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    backEvents.push(bu, bc, br, bt)
    const backState = foldEvents(backSession, backEvents)
    const backMeter = ctx.tokenMeter.measure(backSession)
    const backRange = selectRecallableRange(backSession, backMeter, 0, backState)
    const backPlan = planChunks(
      backSession,
      backRange!,
      backMeter,
      backState,
      new Map(backEvents.map(e => [e.seq, e])),
      200,
    )
    expect(backPlan.stubChunks[0]?.shadowedSeqs).toEqual([bu.seq])

    // Tail retention snaps backward across an open tool pair so keepFromIdx hits compactableStartIdx -> null.
    const unbalTail = ctx.sessions.create(brandString<SessionId>('plan-unbal-tail'))
    const utEvents: SessionEvent[] = []
    utEvents.push(unbalTail.append('turn/start', { turn: 1 }))
    utEvents.push(unbalTail.append('step/start', { turn: 1, step: 1 }))
    utEvents.push(unbalTail.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('t1'), name: 'read', arguments: '{}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' }))
    utEvents.push(unbalTail.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('t1'),
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' }))
    const utState = foldEvents(unbalTail, utEvents)
    expect(selectRecallableRange(unbalTail, ctx.tokenMeter.measure(unbalTail), 0, utState)).toBeNull()

    // Range whose sole node is a superseded state checkpoint marks state-only codeOnly stub.
    const stateOnlySlice = ctx.sessions.create(brandString<SessionId>('plan-state-only'))
    const stEvents: SessionEvent[] = []
    stEvents.push(stateOnlySlice.append('turn/start', { turn: 1 }))
    const stStart = stateOnlySlice.append('compaction/start', { compactionId: CMP_ID, turn: 1 })
    const stSum = stateOnlySlice.append('compaction/summary', {
      compactionId: CMP_ID,
      summary: [{ type: 'text', text: 'huge state' }],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
      shadowedSeqs: [SessionSeq(0)],
      shadowedTokenCount: 100,
      provider: MODEL,
      model: MODEL,
    })
    const stFooter = formatCheckpointFooter('state', stSum.seq, { start: SessionSeq(0), end: SessionSeq(0) })
    const stNode = stateOnlySlice.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${'S'.repeat(1600)}\n${stFooter}` }],
      source: compactCheckpointSource(CMP_ID),
    }), { surfaceOp: 'append' })
    const stTail1 = stateOnlySlice.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'next' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const stTail2 = stateOnlySlice.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'final' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    stEvents.push(stStart, stSum, stNode, stTail1, stTail2)
    const stState = foldEvents(stateOnlySlice, stEvents)
    const stMeter = ctx.tokenMeter.measure(stateOnlySlice)
    const stRange = selectRecallableRange(stateOnlySlice, stMeter, 0, stState)
    const stPlan = planChunks(
      stateOnlySlice,
      stRange!,
      stMeter,
      stState,
      new Map(stEvents.map(e => [e.seq, e])),
      200,
    )
    expect(stPlan.stubChunks[0]?.codeOnly).toBe(true)
    expect(stPlan.stubChunks[0]?.codeOnlyReason).toBe('state-only')
  })
})

describe('compact-recallable summarizer', () => {
  it('builds layered stub messages and state messages, code-only bodies, and footers', () => {
    const ctx = new Context()
    new SessionStore(ctx)
    const session = ctx.sessions.create(brandString<SessionId>('sum-msgs'))
    const msgEvent = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'chunk body' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const stubMsgs = buildStubMessages({
      passStartStateText: 'PASS_START_STATE',
      priorKeywordLines: ['Keywords: alpha'],
      recentStubs: ['Stub 1'],
      chunkEvents: [msgEvent],
    })
    expect(stubMsgs[0]?.content[0]).toEqual({ type: 'text', text: STUB_PREAMBLE })
    expect(JSON.stringify(stubMsgs[1])).toContain('PASS_START_STATE')
    expect(JSON.stringify(stubMsgs[2])).toContain('Keywords: alpha')
    expect(JSON.stringify(stubMsgs[3])).toContain('Stub 1')
    expect(JSON.stringify(stubMsgs[4])).toContain('chunk body')

    const minimalStub = buildStubMessages({
      passStartStateText: null,
      priorKeywordLines: [],
      recentStubs: [],
      chunkEvents: [msgEvent],
    })
    expect(minimalStub).toHaveLength(2)

    const stateMsgs = buildStateMessages({ priorStateText: 'PRIOR_STATE', staledEvents: [msgEvent] })
    expect(stateMsgs[0]?.content[0]).toEqual({ type: 'text', text: STATE_PREAMBLE })
    expect(JSON.stringify(stateMsgs[1])).toContain('PRIOR_STATE')
    expect(buildStateMessages({ priorStateText: null, staledEvents: [msgEvent] })).toHaveLength(2)

    expect(buildCodeOnlyStubBody('recall-only', { start: SessionSeq(1), end: SessionSeq(4) })).toContain('recall')
    expect(buildCodeOnlyStubBody('state-only', { start: SessionSeq(1), end: SessionSeq(1) })).toContain('working-memory state')
    expect(buildCodeOnlyStubBody('fallback', { start: SessionSeq(1), end: SessionSeq(4) })).toContain('unavailable')

    const footer = formatCheckpointFooter('stub', SessionSeq(9), { start: SessionSeq(1), end: SessionSeq(4) })
    expect(attachCheckpointFooter('stub', 'Summary\n', SessionSeq(9), { start: SessionSeq(1), end: SessionSeq(4) }))
      .toBe(`Summary\n${footer}`)
    expect(attachCheckpointFooter('stub', '   ', SessionSeq(9), { start: SessionSeq(1), end: SessionSeq(4) })).toBe(footer)
    expect(summaryBlocksToText([
      { type: 'text', text: 'a' },
      { type: 'reasoning', text: 'skip' },
      { type: 'text', text: 'b' },
    ])).toBe('a\nb')
  })

  it('runs direct LLM summary calls and fails closed on missing route, truncation, error, image, and empty text', async () => {
    const ctx = new Context()
    new LlmRuntime(ctx)
    new SessionStore(ctx)
    const adapter = new ScriptedAdapter()
    ctx.llm.registerAdapter([MODEL], adapter)
    const session = ctx.sessions.create(brandString<SessionId>('sum-llm'))
    const owner = { session, options: {} } as Agent
    const msgs = buildStateMessages({ priorStateText: null, staledEvents: [] })

    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: '', summarizationModel: '' },
      msgs,
      200,
      owner,
      undefined,
    )).rejects.toThrow('no provider/model available')

    adapter.chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'compact output' } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const ok = await runSummaryCall(
      ctx,
      { summarizationProvider: MODEL, summarizationModel: MODEL },
      msgs,
      200,
      owner,
      undefined,
      new AbortController().signal,
    )
    expect(ok.llmStreamCall).toBe(true)
    expect(ok.usage).toEqual({ inputTokens: 10, outputTokens: 5 })

    adapter.chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'partial' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]
    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: MODEL, summarizationModel: MODEL },
      msgs,
      200,
      owner,
      undefined,
    )).rejects.toMatchObject({ code: 'MAX_TOKENS' })

    adapter.chunks = [
      { type: 'finish', reason: { kind: 'error', failure: { code: 'API_ERROR', message: 'boom' } } },
    ]
    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: '', summarizationModel: '' },
      msgs,
      200,
      owner,
      { provider: MODEL, model: MODEL },
    )).rejects.toThrow('boom')

    adapter.chunks = [
      { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } },
    ]
    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: '', summarizationModel: '' },
      msgs,
      200,
      owner,
      { provider: MODEL, model: MODEL },
    )).rejects.toThrow('cancelled')

    adapter.chunks = [
      { type: 'block-start', index: 0, blockType: 'image' },
      {
        type: 'block-end',
        index: 0,
        block: {
          type: 'image',
          attachment: {
            attachmentId: brandString<AttachmentId>('sha256:' + 'b'.repeat(64)),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: '', summarizationModel: '' },
      msgs,
      200,
      owner,
      { provider: MODEL, model: MODEL },
    )).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })

    adapter.chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '   ' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    await expect(runSummaryCall(
      ctx,
      { summarizationProvider: '', summarizationModel: '' },
      msgs,
      200,
      owner,
      { provider: MODEL, model: MODEL },
    )).rejects.toThrow('no text summary content')
  })
})
