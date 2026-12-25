import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import {
  compactCheckpointSource,
  formatCheckpointFooter,
  parseCheckpointFooter,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import RecallableCompactionEngine from '@deepseek-ai/dsh-compact-recallable'
import type {
  StateSummarizationInput,
  StubSummarizationInput,
  SummaryResult,
} from '@deepseek-ai/dsh-compact-recallable/src/summarizer.ts'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import * as toolRecall from '@deepseek-ai/dsh-tool-recall'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  LlmError,
  type ContentBlock,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionLogOffset, SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolsService, { type ToolDefinition, type ToolRegistry, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent, ModelSelection, PreStepDecision, RequestErrorAction } from '@deepseek-ai/dsh-agent'

const MODEL = 'recall-model'
const MODEL_ALT = 'recall-model-alt'
const SMALL_MODEL = 'small-model'
const SIGNAL = new AbortController().signal

class WindowAdapter extends LlmAdapter {
  constructor(private readonly windows: Readonly<Record<string, number>>) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const contextWindow = this.windows[provider]
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ScriptedRecallEngine extends RecallableCompactionEngine {
  stubCalls: StubSummarizationInput[] = []
  stateCalls: StateSummarizationInput[] = []
  stubHandler: ((input: StubSummarizationInput, index: number) => Promise<SummaryResult> | SummaryResult) | undefined
  stateHandler: ((input: StateSummarizationInput, index: number) => Promise<SummaryResult> | SummaryResult) | undefined

  protected override async summarizeStub(
    input: StubSummarizationInput,
    _agent: Agent,
    _signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const index = this.stubCalls.push(input) - 1
    if (this.stubHandler !== undefined) return this.stubHandler(input, index)
    return {
      summary: [{ type: 'text', text: `Stub entry ${index + 1}.\nKeywords: kw-${index + 1}` }],
      provider: MODEL,
      model: MODEL,
      maxTokens: this.config.stubTokens,
    }
  }

  protected override async summarizeState(
    input: StateSummarizationInput,
    _agent: Agent,
    _signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const index = this.stateCalls.push(input) - 1
    if (this.stateHandler !== undefined) return this.stateHandler(input, index)
    return {
      summary: [{ type: 'text', text: `State v${index + 1}: active decisions preserved.` }],
      provider: MODEL,
      model: MODEL,
      maxTokens: this.config.stateMaxTokens,
      rawOutput: [{ type: 'text', text: `State v${index + 1}: active decisions preserved.` }],
    }
  }
}

async function createEnv(config: ConstructorParameters<typeof RecallableCompactionEngine>[1] = {}, mountTools = false) {
  const ctx = new Context()
  new LlmRuntime(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  new TokenMeter(ctx)
  ctx.llm.registerAdapter([MODEL, MODEL_ALT, SMALL_MODEL, 'no-cap'], new WindowAdapter({
    [MODEL]: 2_000,
    [MODEL_ALT]: 4_000,
    [SMALL_MODEL]: 800,
  }))
  await ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  if (mountTools) {
    new SystemPrompt(ctx, {})
    new ToolsService(ctx)
    const sources: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = []
    const root: ToolRegistry = {
      register(_tool) {
        return () => {}
      },
      include(src) {
        sources.push(src)
        return () => {
          const idx = sources.indexOf(src)
          if (idx >= 0) sources.splice(idx, 1)
        }
      },
      get(name, scope) {
        for (const src of sources) {
          const found = src.get(name, scope)
          if (found !== undefined) return found
        }
        return undefined
      },
      getAll(scope): readonly ToolDefinition[] {
        return sources.flatMap(src => src.getAll(scope))
      },
    }
    ctx.tools.setRoot(root)
    await ctx.plugin(toolRecall)
  }
  await ctx.plugin(ScriptedRecallEngine, {
    headroomTokens: 100,
    retainTokens: 120,
    chunkTokens: 400,
    stubTokens: 100,
    stateMaxTokens: 256,
    thresholdRatio: 0.5,
    ...config,
  })
  const engine = ctx.compaction as ScriptedRecallEngine
  return { ctx, engine }
}

function makeAgent(session: Session, provider = MODEL, model = MODEL): Agent {
  return {
    session,
    options: { provider, model },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
  } as Agent
}

function preStep(
  ctx: Context,
  agent: Agent,
  modelSelection: ModelSelection,
  signal: AbortSignal = SIGNAL,
): Promise<PreStepDecision> {
  return ctx.waterfall('agent/pre-step', {
    agent,
    messages: [],
    turn: 1,
    step: 1,
    signal,
    modelSelection,
  }, () => Promise.resolve<PreStepDecision>({ kind: 'enter', messages: [] }))
}

function requestError(
  ctx: Context,
  agent: Agent,
  failure: LlmError,
  signal: AbortSignal = SIGNAL,
): Promise<RequestErrorAction> {
  return ctx.waterfall('agent/request-error', {
    agent,
    turn: 1,
    step: 1,
    provider: MODEL,
    failure: failure.failure,
    retryPolicy: undefined,
    signal,
  }, () => Promise.resolve<RequestErrorAction>(undefined))
}

function failOnAppend(session: Session, failType: string, message: string): void {
  const origAppend = session.append
  vi.spyOn(session, 'append').mockImplementation((...args) => {
    if (args[0] === failType) throw new Error(message)
    return Reflect.apply(origAppend, session, args)
  })
}

function appendTurn(
  session: Session,
  turn: number,
  userText: string,
  assistantText: string,
  options?: { withSystem?: string; withHeader?: boolean; provider?: string; model?: string; adapterDefaults?: true },
): void {
  const provider = options?.provider ?? MODEL
  const model = options?.model ?? MODEL
  session.append('turn/start', { turn })
  if (options?.withSystem !== undefined) {
    session.append('system/message', {
      turn,
      step: 1,
      message: createSystemMessage(options.withSystem),
    }, { surfaceOp: 'append' })
  }
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: userText }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  if (options?.withHeader === true) {
    session.append('request/header', {
      header: {
        config: { provider, model, reasoningEffort: 'high' as never, maxTokens: 50 },
        ...options.adapterDefaults === true ? { adapterDefaults: { maxTokens: true } } : {},
      },
      reason: 'initial',
    })
  }
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: assistantText }],
      source: { provider, model },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function surfaceTexts(session: Session): string[] {
  return session.deriveMessages().map(message =>
    message.content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n'))
}

describe('RecallableCompactionEngine end-to-end', () => {
  it('performs multi-pass compaction with byte-identical frozen stubs and two-hop recall reachability', async () => {
    const { ctx, engine } = await createEnv({ thresholdRatio: 0.3, chunkTokens: 320, stubTokens: 64, retainTokens: 80 }, true)
    const session = ctx.sessions.create(brandString<SessionId>('multi-pass'))
    const agent = makeAgent(session)

    appendTurn(session, 1, `Turn1 UNIQUE_PASS1_SECRET ${'alpha '.repeat(140)}`, `Resp1 ${'beta '.repeat(100)}`, {
      withSystem: 'System head',
      withHeader: true,
    })
    appendTurn(session, 2, `Turn2 ${'gamma '.repeat(140)}`, `Resp2 ${'delta '.repeat(100)}`)
    appendTurn(session, 3, `Turn3 ${'epsilon '.repeat(140)}`, `Resp3 ${'zeta '.repeat(100)}`)
    appendTurn(session, 4, 'Turn4 tail', 'Resp4 tail')
    session.append('turn/start', { turn: 5 })

    // Pass 1 yields [system][stubs...][state][tail].
    const pass1 = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
    expect(pass1).not.toBeNull()
    const texts1 = surfaceTexts(session)
    const stubs1 = texts1.filter(t => parseCheckpointFooter(t)?.kind === 'stub')
    const states1 = texts1.filter(t => parseCheckpointFooter(t)?.kind === 'state')
    expect(stubs1.length).toBeGreaterThanOrEqual(1)
    expect(states1).toHaveLength(1)
    const state1Footer = parseCheckpointFooter(states1[0]!)!
    expect(state1Footer.kind).toBe('state')

    // Add more turns and run Pass 2.
    session.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
    appendTurn(session, 6, `Turn6 ${'eta '.repeat(140)}`, `Resp6 ${'theta '.repeat(100)}`)
    appendTurn(session, 7, `Turn7 ${'iota '.repeat(140)}`, `Resp7 ${'kappa '.repeat(100)}`)
    appendTurn(session, 8, `Turn8 ${'lambda '.repeat(140)}`, `Resp8 ${'mu '.repeat(100)}`)
    appendTurn(session, 9, 'Turn9 tail', 'Resp9 tail')
    session.append('turn/start', { turn: 10 })

    // Pass 2 must keep every Pass-1 stub 100% byte-identical and fold Pass-1 state without a tombstone.
    const pass2 = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
    expect(pass2).not.toBeNull()
    const texts2 = surfaceTexts(session)
    const stubs2 = texts2.filter(t => parseCheckpointFooter(t)?.kind === 'stub')
    const states2 = texts2.filter(t => parseCheckpointFooter(t)?.kind === 'state')
    expect(stubs2.length).toBeGreaterThan(stubs1.length)
    expect(stubs2.slice(0, stubs1.length)).toEqual(stubs1)
    expect(states2).toHaveLength(1)
    // Prior stub keywords must be fed to Pass-2 stub calls.
    expect(engine.stubCalls.some(c => c.priorKeywordLines.some(line => line.includes('kw-1')))).toBe(true)

    // Verify two-hop reachability via tool-recall against the real session log!
    const exec = {
      callId: brandString<ToolCallId>('tc-1'),
      signal: SIGNAL,
      agent,
    } as ToolRunContext
    const search = await ctx.tools.get('history_search')!.execute({ query: 'Turn6' }, exec) as toolRecall.HistorySearchValue
    expect(search.matched).toBeGreaterThanOrEqual(1)
    const readNewStub = await ctx.tools.get('history_read')!.execute(
      { checkpoint: `c${parseCheckpointFooter(stubs2[stubs1.length]!)!.summarySeq}` },
      exec,
    ) as toolRecall.HistoryReadValue
    expect(readNewStub.transcript).toContain('[prior state checkpoint]')
    expect(readNewStub.transcript).toContain(`[state checkpoint c${state1Footer.summarySeq}:`)

    // Confirm Pass-1 state's own shadowed span is also still reachable directly and via search.
    const secretSearch = await ctx.tools.get('history_search')!.execute({ query: 'UNIQUE_PASS1_SECRET' }, exec) as toolRecall.HistorySearchValue
    expect(secretSearch.matched).toBeGreaterThanOrEqual(1)
  })

  it('stubs recall-only chunks with zero LLM call and degrades failing stub calls cleanly', async () => {
    const { ctx, engine } = await createEnv({ thresholdRatio: 0.2, chunkTokens: 280, stubTokens: 64, retainTokens: 40 })
    const session = ctx.sessions.create(brandString<SessionId>('recall-only-and-fallback'))
    const agent = makeAgent(session)

    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('hr-1'), name: 'history_read', arguments: '{"checkpoint":"c1"}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('hr-1'),
        content: [{ type: 'text', text: 'recalled '.repeat(220) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendTurn(session, 2, `Chunk2 ${'prose '.repeat(220)}`, `Resp2 ${'words '.repeat(120)}`)
    appendTurn(session, 3, `Chunk3 ${'notes '.repeat(220)}`, `Resp3 ${'lines '.repeat(120)}`)
    appendTurn(session, 4, 'tail user', 'tail assistant')
    session.append('turn/start', { turn: 5 })

    engine.stubHandler = () => {
      throw new Error('transient stub llm failure')
    }
    const result = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
    expect(result).not.toBeNull()
    const texts = surfaceTexts(session)
    // Chunk 1 is recall-only -> code-only stub without invoking stubHandler!
    expect(texts.some(t => t.includes('Prior history recall'))).toBe(true)
    // Chunk 2 stub failed -> degraded to fallback code-only stub while pass succeeded!
    expect(texts.some(t => t.includes('index summary unavailable'))).toBe(true)
  })

  it('inflation guard defers automatic compaction without surface writes and rejects manual compactNow', async () => {
    const { ctx, engine } = await createEnv({ thresholdRatio: 0.1, chunkTokens: 400, stubTokens: 64, retainTokens: 20 })
    const session = ctx.sessions.create(brandString<SessionId>('inflation-guard'))
    const agent = makeAgent(session)
    appendTurn(session, 1, 'short older', 'short reply', { withHeader: true })
    appendTurn(session, 2, 'tail', 'tail reply')
    session.append('turn/start', { turn: 3 })

    engine.stateHandler = () => ({
      summary: [{ type: 'text', text: 'bloated summary '.repeat(200) }],
      provider: MODEL,
      model: MODEL,
    })
    const genBefore = session.surface.replaceGeneration
    const deferred = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
    expect(deferred).toBeNull()
    expect(session.surface.replaceGeneration).toBe(genBefore)

    // Manual compactNow throws ManualCompactionError('summary') when inflation guard rejects.
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    await expect(engine.compactNow(agent, SIGNAL)).rejects.toMatchObject({ code: 'summary' })
  })

  it('recovers from mid-commit crash both with and without session/end-seed and adopts legacy head checkpoint', async () => {
    const { ctx, engine } = await createEnv({ thresholdRatio: 0.8, chunkTokens: 1000, stubTokens: 64, retainTokens: 40 })

    // Case 1: simulated mid-commit crash (unmatched compaction/start + committed stub without state checkpoint).
    const s1 = ctx.sessions.create(brandString<SessionId>('crash-recover'))
    appendTurn(s1, 1, `Older ${'data '.repeat(200)}`, 'ok', { withSystem: 'Sys', withHeader: true })
    const cmpOld = brandString<CompactionId>('cmp-old')
    const stOld = s1.append('compaction/start', { compactionId: cmpOld, turn: 1 })
    const oldStateSum = s1.append('compaction/summary', {
      compactionId: cmpOld,
      summary: [{ type: 'text', text: 'Prior state merge base' }],
      shadowedRange: { start: SessionSeq(2), end: SessionSeq(2) },
      shadowedSeqs: [SessionSeq(2)],
      shadowedTokenCount: 10,
      provider: MODEL,
      model: MODEL,
    })
    const oldStateFooter = formatCheckpointFooter('state', oldStateSum.seq, { start: SessionSeq(2), end: SessionSeq(2) })
    const oldStateMsg = s1.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Prior state merge base\n${oldStateFooter}` }],
      source: compactCheckpointSource(cmpOld),
    }), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(2) },
      sourceEventSeqs: [stOld.seq, oldStateSum.seq, SessionSeq(2)],
    })
    s1.append('compaction/end', { compactionId: cmpOld, turn: 1 })
    const orphanCmp = brandString<CompactionId>('cmp-crash')
    const orphanStart = s1.append('compaction/start', {
      compactionId: orphanCmp,
      sourceCommandId: brandString<CommandId>('cmd-crash'),
      turn: 1,
    })
    const stubSum = s1.append('compaction/summary', {
      compactionId: orphanCmp,
      summary: [{ type: 'text', text: 'Committed stub before crash' }],
      shadowedRange: { start: oldStateMsg.seq, end: oldStateMsg.seq },
      shadowedSeqs: [oldStateMsg.seq],
      shadowedTokenCount: 20,
      provider: MODEL,
      model: MODEL,
    })
    const stubFooter = formatCheckpointFooter('stub', stubSum.seq, { start: oldStateMsg.seq, end: oldStateMsg.seq })
    s1.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Committed stub before crash\nKeywords: crash-kw\n${stubFooter}` }],
      source: compactCheckpointSource(orphanCmp),
    }), {
      surfaceOp: { op: 'replace', startSeq: oldStateMsg.seq, endSeq: oldStateMsg.seq },
      sourceEventSeqs: [orphanStart.seq, stubSum.seq, oldStateMsg.seq],
    })
    appendTurn(s1, 2, `Remaining ${'work '.repeat(120)}`, 'reply 2')
    appendTurn(s1, 3, 'tail', 'tail reply')
    s1.append('turn/start', { turn: 4 })

    // Even a bloated summary commits in recovery mode to restore [stubs...][state][tail].
    engine.stateHandler = input => ({
      summary: [{ type: 'text', text: `Recovered from ${input.priorStateText ?? 'none'} `.repeat(20) }],
      provider: MODEL,
      model: MODEL,
    })
    const recovered = await engine.compactIfNeeded(makeAgent(s1), 'pressure', SIGNAL)
    expect(recovered).not.toBeNull()
    expect(engine.stateCalls[0]?.priorStateText).toContain('Prior state merge base')
    const after = surfaceTexts(s1)
    expect(after.some(t => parseCheckpointFooter(t)?.kind === 'stub')).toBe(true)
    expect(after.some(t => parseCheckpointFooter(t)?.kind === 'state')).toBe(true)

    // Case 2: stale unmatched start before session/end-seed + legacy head checkpoint adoption.
    const s2 = ctx.sessions.create(brandString<SessionId>('legacy-seed'))
    appendTurn(s2, 1, `Initial ${'legacy '.repeat(150)}`, 'done', { withSystem: 'Sys', withHeader: true })
    const legCmp = brandString<CompactionId>('cmp-leg')
    const legStart = s2.append('compaction/start', { compactionId: legCmp, turn: 1 })
    const legSum = s2.append('compaction/summary', {
      compactionId: legCmp,
      summary: [{ type: 'text', text: 'Legacy summary body' }],
      shadowedRange: { start: SessionSeq(2), end: SessionSeq(2) },
      shadowedSeqs: [SessionSeq(2)],
      shadowedTokenCount: 15,
      provider: MODEL,
      model: MODEL,
    })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Legacy checkpoint without footer' }],
      source: compactCheckpointSource(legCmp),
    }), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(2) },
      sourceEventSeqs: [legStart.seq, legSum.seq, SessionSeq(2)],
    })
    s2.append('session/end-seed', { inherited: true })
    appendTurn(s2, 2, `More ${'text '.repeat(150)}`, 'more reply')
    appendTurn(s2, 3, 'tail', 'tail')
    s2.append('turn/start', { turn: 4 })
    expect(oldStateSum.seq).toBeGreaterThanOrEqual(0)

    engine.stateCalls = []
    engine.stateHandler = () => ({
      summary: [{ type: 'text', text: 'Adopted state' }],
      provider: MODEL,
      model: MODEL,
    })
    const adopted = await engine.compactIfNeeded(makeAgent(s2), 'pressure', SIGNAL)
    expect(adopted).not.toBeNull()
    expect(engine.stateCalls[0]?.priorStateText).toBe('Legacy checkpoint without footer')
  })

  it('handles compactRegion, summary-error recovery, manual failures, auto listeners, overflow, model switch, and HMR disposal', async () => {
    const { ctx, engine } = await createEnv({ thresholdRatio: 0.2, chunkTokens: 400, stubTokens: 64, retainTokens: 40 })
    new ToolResultPruner(ctx, { thresholdChars: 100, headChars: 20, tailChars: 20 })

    // No requestHeader -> compactIfNeeded returns null.
    const noHeader = ctx.sessions.create(brandString<SessionId>('no-header'))
    expect(await engine.compactIfNeeded(makeAgent(noHeader), 'pressure', SIGNAL)).toBeNull()

    // compactRegion validation errors + happy path + summary-error waterfall recovery.
    const reg = ctx.sessions.create(brandString<SessionId>('region-test'))
    appendTurn(reg, 1, `Long ${'region '.repeat(120)}`, 'resp', { withSystem: 'Sys', withHeader: true })
    appendTurn(reg, 2, 'tail', 'tail')
    const ag = makeAgent(reg)
    await expect(engine.compactRegion(SessionSeq(999), SessionSeq(999), ag)).rejects.toThrow('start seq')
    await expect(engine.compactRegion(SessionSeq(2), SessionSeq(999), ag)).rejects.toThrow('end seq')
    await expect(engine.compactRegion(SessionSeq(5), SessionSeq(2), ag)).rejects.toThrow('after end seq')
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(2), ag)).rejects.toThrow('protected initial system')
    // No open turn rejects.
    await expect(engine.compactRegion(SessionSeq(2), SessionSeq(5), ag)).rejects.toThrow('no open turn')

    reg.append('turn/start', { turn: 3 })
    let attempts = 0
    engine.stateHandler = () => {
      attempts += 1
      if (attempts === 1) throw new Error('temporary state failure')
      return { summary: [{ type: 'text', text: 'recovered state' }], provider: MODEL, model: MODEL }
    }
    const disposeRecover = ctx.on('compaction/summary-error', () => true)
    const regResult = await engine.compactRegion(SessionSeq(2), SessionSeq(5), ag)
    disposeRecover()
    expect(regResult.summary[0]).toEqual({ type: 'text', text: 'recovered state' })

    // Unbalanced start/end validation.
    reg.append('assistant/message', {
      turn: 3,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('tc-bal'), name: 'read', arguments: '{}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    const callSeq = reg.surface.nodes.at(-1)!
    reg.append('tool/result', {
      turn: 3,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('tc-bal'),
        content: [{ type: 'text', text: 'res' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const resSeq = reg.surface.nodes.at(-1)!
    await expect(engine.compactRegion(resSeq, resSeq, ag)).rejects.toThrow('not a balanced boundary')
    await expect(engine.compactRegion(callSeq, callSeq, ag)).rejects.toThrow('not a balanced boundary')

    // Automatic pre-step: pressure, model switch, TargetPressureConfigError warning suppression, and abort.
    const noCap = ctx.sessions.create(brandString<SessionId>('no-cap'))
    appendTurn(noCap, 1, 'hi', 'ok', { withHeader: true, provider: 'no-cap', model: 'no-cap' })
    noCap.append('turn/start', { turn: 2 })
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    await preStep(ctx, makeAgent(noCap, 'no-cap', 'no-cap'), { provider: 'no-cap', model: 'no-cap' })
    await preStep(ctx, makeAgent(noCap, 'no-cap', 'no-cap'), { provider: 'no-cap', model: 'no-cap' })
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // Model switch failure throws MODEL_SWITCH_COMPACTION_FAILED.
    const sw = ctx.sessions.create(brandString<SessionId>('switch-fail'))
    appendTurn(sw, 1, `Big ${'switch '.repeat(300)}`, 'ok', { withHeader: true, adapterDefaults: true })
    sw.append('turn/start', { turn: 2 })
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'tiny' }], provider: MODEL, model: MODEL })
    await expect(preStep(ctx, makeAgent(sw), { provider: SMALL_MODEL, model: SMALL_MODEL })).rejects.toMatchObject({
      code: 'MODEL_SWITCH_COMPACTION_FAILED',
    })

    // Aborted pre-step delegates directly.
    const ac = new AbortController()
    ac.abort()
    const proceed = await preStep(ctx, makeAgent(sw), { provider: MODEL, model: MODEL }, ac.signal)
    expect(proceed).toEqual({ kind: 'enter', messages: [] })

    // Overflow recovery: prunes & summarizes -> retries; assistant/message & idle clear retry counter.
    const ov = ctx.sessions.create(brandString<SessionId>('overflow-test'))
    appendTurn(ov, 1, `Old ${'overflow '.repeat(120)}`, 'reply', { withHeader: true })
    appendTurn(ov, 2, 'tail', 'tail')
    ov.append('turn/start', { turn: 3 })
    const ovAgent = makeAgent(ov)
    const action = await requestError(ctx, ovAgent, new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))
    expect(action).toEqual({ kind: 'retry' })

    // Second overflow exceeds maxOverflowRetries (default 1) -> delegates.
    const action2 = await requestError(ctx, ovAgent, new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))
    expect(action2).toBeUndefined()

    // Assistant message clears overflowRetries.
    ov.append('assistant/message', {
      turn: 3,
      step: 1,
      stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: MODEL, model: MODEL } }),
    }, { surfaceOp: 'append' })
    ctx.emit('agent/status', { agent: ovAgent, status: 'idle' })

    // Overflow where pruner advances surface before summary fails still returns retry.
    const ovPrune = ctx.sessions.create(brandString<SessionId>('overflow-prune'))
    appendTurn(ovPrune, 1, 'setup', 'ok', { withHeader: true })
    ovPrune.append('turn/start', { turn: 2 })
    ovPrune.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('pr-1'), name: 'read', arguments: '{}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    ovPrune.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('pr-1'),
        content: [{ type: 'text', text: 'Z'.repeat(500) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    ovPrune.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    engine.stateHandler = () => {
      throw new Error('summary broke after prune')
    }
    const pruneRetry = await requestError(ctx, makeAgent(ovPrune), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))
    expect(pruneRetry).toEqual({ kind: 'retry' })

    // Manual compactNow: no-op null, sourceCommandId, busy, cancelled, changed, persistence.
    const tiny = ctx.sessions.create(brandString<SessionId>('manual-tiny'))
    expect(await engine.compactNow(makeAgent(tiny), SIGNAL)).toBeNull()

    const busyAgent: Agent = {
      ...makeAgent(tiny),
      runMaintenance<T>(): Promise<T> {
        throw new Error('busy')
      },
    }
    await expect(Promise.resolve().then(() => engine.compactNow(busyAgent, SIGNAL))).rejects.toMatchObject({
      code: 'busy',
    })

    const mSession = ctx.sessions.create(brandString<SessionId>('manual-ok'))
    appendTurn(mSession, 1, `Manual ${'history '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(mSession, 2, 'tail', 'ok')
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'manual state' }], provider: MODEL, model: MODEL })
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(new Error('disk full'))
    await expect(engine.compactNow(makeAgent(mSession), SIGNAL, brandString<CommandId>('cmd-m'))).rejects.toMatchObject({
      code: 'persistence',
    })

    // Manual cancelled by agentSignal.
    const agentAc = new AbortController()
    const cancelAgent = {
      session: mSession,
      options: { provider: MODEL, model: MODEL },
      runMaintenance<T>(task: (sig: AbortSignal) => Promise<T>): Promise<T> {
        agentAc.abort(new Error('agent stopped'))
        return task(agentAc.signal)
      },
    } as Agent
    await expect(engine.compactNow(cancelAgent, SIGNAL)).rejects.toMatchObject({ code: 'cancelled' })

    // Manual changed-span detection.
    const chgSession = ctx.sessions.create(brandString<SessionId>('manual-changed'))
    appendTurn(chgSession, 1, `Change ${'history '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(chgSession, 2, 'tail', 'ok')
    engine.stateHandler = () => {
      chgSession.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'mutated' }],
        source: { kind: 'user' },
      }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) }, sourceEventSeqs: [SessionSeq(1)] })
      return { summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL }
    }
    await expect(engine.compactNow(makeAgent(chgSession), SIGNAL)).rejects.toMatchObject({ code: 'changed' })

    // Manual open-turn busy check.
    chgSession.append('turn/start', { turn: 3 })
    await expect(engine.compactNow(makeAgent(chgSession), SIGNAL)).rejects.toMatchObject({ code: 'busy' })

    // Live unmatched compaction/start blocks non-recovery compaction.
    const locked = ctx.sessions.create(brandString<SessionId>('locked'))
    appendTurn(locked, 1, 'hello', 'world', { withHeader: true })
    locked.append('turn/start', { turn: 2 })
    locked.append('compaction/start', { compactionId: brandString<CompactionId>('cmp-lock'), turn: 2 })
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(1), makeAgent(locked))).rejects.toMatchObject({
      code: 'busy',
    })

    // Exercise base RecallableCompactionEngine.summarizeStub and summarizeState directly through ctx.llm.
    const ctxDirect = new Context()
    new LlmRuntime(ctxDirect)
    new SessionStore(ctxDirect)
    new SessionProjectionRegistry(ctxDirect)
    new TokenMeter(ctxDirect)
    ctxDirect.llm.registerAdapter([MODEL], new WindowAdapter({ [MODEL]: 2_000 }))
    await ctxDirect.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
    await ctxDirect.plugin(RecallableCompactionEngine, {
      headroomTokens: 100,
      retainTokens: 40,
      chunkTokens: 280,
      stubTokens: 64,
      stateMaxTokens: 256,
      thresholdRatio: 0.2,
    })
    const directEngine = ctxDirect.compaction as RecallableCompactionEngine
    const ds = ctxDirect.sessions.create(brandString<SessionId>('direct-llm'))
    appendTurn(ds, 1, `Chunk1 ${'a '.repeat(260)}`, `Reply1 ${'b '.repeat(120)}`, { withHeader: true })
    appendTurn(ds, 2, `Chunk2 ${'c '.repeat(260)}`, `Reply2 ${'d '.repeat(120)}`)
    appendTurn(ds, 3, 'tail', 'tail')
    ds.append('turn/start', { turn: 4 })
    const directResult = await directEngine.compactIfNeeded(makeAgent(ds), 'pressure', SIGNAL)
    expect(directResult).not.toBeNull()

    // Cover retry exhaustion, context-overflow null range, recover returning false, abort rethrows, and commit errors.
    const exhaust = ctx.sessions.create(brandString<SessionId>('exhaust'))
    appendTurn(exhaust, 1, `Huge1 ${'z '.repeat(1800)}`, 'ok', { withHeader: true })
    appendTurn(exhaust, 2, `Huge2 ${'y '.repeat(1800)}`, 'ok')
    appendTurn(exhaust, 3, 'tail '.repeat(60), 'tail '.repeat(60))
    exhaust.append('turn/start', { turn: 4 })
    engine.stubHandler = undefined
    let stateSize = 1800
    engine.stateHandler = () => {
      const text = 's'.repeat(stateSize)
      stateSize = 1400
      return { summary: [{ type: 'text', text }], provider: MODEL, model: MODEL }
    }
    await expect(engine.compactIfNeeded(makeAgent(exhaust), 'pressure', SIGNAL)).rejects.toThrow('still above threshold')

    const emptyOv = ctx.sessions.create(brandString<SessionId>('empty-ov'))
    emptyOv.append('turn/start', { turn: 1 })
    emptyOv.append('step/start', { turn: 1, step: 1 })
    emptyOv.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
    emptyOv.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: 'only' }], source: { provider: MODEL, model: MODEL } }),
    }, { surfaceOp: 'append' })
    expect(await engine.compactIfNeeded(makeAgent(emptyOv), 'context-overflow', SIGNAL)).toBeNull()

    // compactRegion inflation guard error and recover returning false.
    const regGuard = ctx.sessions.create(brandString<SessionId>('reg-guard'))
    appendTurn(regGuard, 1, 'tiny', 'tiny', { withHeader: true })
    regGuard.append('turn/start', { turn: 2 })
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'huge '.repeat(80) }], provider: MODEL, model: MODEL })
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(regGuard))).rejects.toThrow('not smaller')
    engine.stateHandler = () => {
      throw new Error('unrecoverable state failure')
    }
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(regGuard))).rejects.toThrow(
      'unrecoverable state failure',
    )

    // Manual commit failure (session.append throws during commit).
    const commitFail = ctx.sessions.create(brandString<SessionId>('commit-fail'))
    appendTurn(commitFail, 1, `Long ${'commit '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(commitFail, 2, 'tail', 'ok')
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'tiny' }], provider: MODEL, model: MODEL })
    failOnAppend(commitFail, 'compaction/summary', 'commit append failed')
    await expect(engine.compactNow(makeAgent(commitFail), SIGNAL)).rejects.toMatchObject({ code: 'commit' })

    // Aborted stub failure rethrows cleanly instead of degrading to fallback.
    const stubAbort = ctx.sessions.create(brandString<SessionId>('stub-abort'))
    appendTurn(stubAbort, 1, `A ${'alpha '.repeat(260)}`, `R ${'beta '.repeat(100)}`, { withHeader: true })
    appendTurn(stubAbort, 2, `B ${'gamma '.repeat(260)}`, `R ${'delta '.repeat(100)}`)
    appendTurn(stubAbort, 3, 'tail', 'ok')
    stubAbort.append('turn/start', { turn: 4 })
    const abortCtrl = new AbortController()
    engine.stubHandler = () => {
      abortCtrl.abort(new Error('aborted stub'))
      throw new Error('aborted stub')
    }
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL })
    await expect(engine.compactIfNeeded(makeAgent(stubAbort), 'pressure', abortCtrl.signal)).rejects.toThrow('aborted stub')

    // Cover auto pre-step success logging, non-target warning, model switch success, request-error guards,
    // concurrent activeCompactions lock, non-Error stub failure, selected-span mutation errors, and close failure.
    const autoSuccess = ctx.sessions.create(brandString<SessionId>('auto-success'))
    appendTurn(autoSuccess, 1, `Big ${'auto '.repeat(500)}`, 'ok', { withHeader: true })
    appendTurn(autoSuccess, 2, 'tail '.repeat(120), 'tail')
    autoSuccess.append('turn/start', { turn: 3 })
    engine.stubHandler = undefined
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'tiny auto' }], provider: MODEL, model: MODEL })
    await preStep(ctx, makeAgent(autoSuccess), { provider: MODEL, model: MODEL })

    // Model switch success with explicit reasoningEffort and caller-set maxTokens.
    const swOk = ctx.sessions.create(brandString<SessionId>('switch-ok'))
    appendTurn(swOk, 1, `Big ${'sw '.repeat(1400)}`, 'ok', { withHeader: true })
    appendTurn(swOk, 2, 'tail '.repeat(120), 'tail')
    swOk.append('turn/start', { turn: 3 })
    await preStep(ctx, makeAgent(swOk), {
      provider: MODEL_ALT,
      model: MODEL_ALT,
      reasoningEffort: brandString<ReasoningEffortId>('low'),
    })
    // Already below MODEL_ALT threshold -> model switch returns null without logging.
    await preStep(ctx, makeAgent(autoSuccess), { provider: MODEL_ALT, model: MODEL_ALT })

    // Pre-step without header skips switchedHeader cleanly; non-Error model switch rejection stringifies.
    const noHdrPre = ctx.sessions.create(brandString<SessionId>('no-hdr-pre'))
    await preStep(ctx, makeAgent(noHdrPre), { provider: MODEL, model: MODEL })
    const swStrFail = ctx.sessions.create(brandString<SessionId>('sw-str-fail'))
    appendTurn(swStrFail, 1, `Big ${'sf '.repeat(900)}`, 'ok', { withHeader: true })
    appendTurn(swStrFail, 2, 'tail '.repeat(120), 'tail')
    swStrFail.append('turn/start', { turn: 3 })
    engine.stateHandler = () => Promise.reject('switch string boom')
    await expect(preStep(ctx, makeAgent(swStrFail), { provider: SMALL_MODEL, model: SMALL_MODEL })).rejects.toMatchObject({
      code: 'MODEL_SWITCH_COMPACTION_FAILED',
    })

    // Non-TargetPressureConfigError non-Error warning in agent/pre-step continues turn.
    engine.stateHandler = () => Promise.reject('non-config string failure')
    const autoWarn = ctx.sessions.create(brandString<SessionId>('auto-warn'))
    appendTurn(autoWarn, 1, `Big ${'warn '.repeat(500)}`, 'ok', { withHeader: true })
    appendTurn(autoWarn, 2, 'tail '.repeat(120), 'tail')
    autoWarn.append('turn/start', { turn: 3 })
    await preStep(ctx, makeAgent(autoWarn), { provider: MODEL, model: MODEL })

    // Call summarizeStub/summarizeState/compactRegion/compactNow on an agent with no route options at all.
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'nr state' }], provider: MODEL, model: MODEL })
    const noRouteAgent = {
      session: ctx.sessions.create(brandString<SessionId>('no-route-agent')),
      options: {},
      runMaintenance: <T>(task: (sig: AbortSignal) => Promise<T>) => task(SIGNAL),
    } as Agent
    appendTurn(noRouteAgent.session, 1, `Long ${'nr '.repeat(400)}`, 'ok')
    appendTurn(noRouteAgent.session, 2, 'tail', 'ok')
    expect(await engine.compactNow(noRouteAgent, SIGNAL)).not.toBeNull()
    noRouteAgent.session.append('turn/start', { turn: 3 })
    const ctxNR = new Context()
    new LlmRuntime(ctxNR)
    new SessionStore(ctxNR)
    new SessionProjectionRegistry(ctxNR)
    new TokenMeter(ctxNR)
    ctxNR.llm.registerAdapter([MODEL], new WindowAdapter({ [MODEL]: 2_000 }))
    await ctxNR.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
    await ctxNR.plugin(RecallableCompactionEngine, {
      auto: false,
      summarizationProvider: MODEL,
      summarizationModel: MODEL,
      headroomTokens: 100,
      retainTokens: 40,
      chunkTokens: 400,
      stubTokens: 64,
      stateMaxTokens: 256,
    })
    const nrRun = ctxNR.compaction as RecallableCompactionEngine
    const nrOnly = ctxNR.sessions.create(brandString<SessionId>('nr-only'))
    nrOnly.append('turn/start', { turn: 1 })
    nrOnly.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Long ${'x '.repeat(300)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const nrOnlyNodes = [...nrOnly.surface.nodes]
    const nrManualOnly = ctx.sessions.create(brandString<SessionId>('nr-manual-only'))
    nrManualOnly.append('turn/start', { turn: 1 })
    nrManualOnly.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Long ${'m '.repeat(300)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    nrManualOnly.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    nrManualOnly.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(await engine.compactNow({
      session: nrManualOnly,
      options: {},
      runMaintenance: <T>(task: (sig: AbortSignal) => Promise<T>) => task(SIGNAL),
    } as Agent, SIGNAL)).not.toBeNull()
    const nrRes = await nrRun.compactRegion(nrOnlyNodes[0]!, nrOnlyNodes[0]!, {
      session: nrOnly,
      options: {},
    } as Agent)
    expect(nrRes).toBeDefined()
    const nrStubTarget = Reflect.get(nrRun, 'summarizeStub') as (
      input: StubSummarizationInput,
      agent: Agent,
      signal?: AbortSignal,
    ) => Promise<SummaryResult>
    expect(await nrStubTarget.call(
      nrRun,
      { passStartStateText: null, priorKeywordLines: [], recentStubs: [], chunkEvents: [] },
      { session: nrOnly, options: {} } as Agent,
    )).toBeDefined()

    // Overflow where pruner advances surface and summary guard defers (result === null) still retries.
    const ovPruneGuard = ctx.sessions.create(brandString<SessionId>('overflow-prune-guard'))
    appendTurn(ovPruneGuard, 1, 'tiny', 'ok', { withHeader: true })
    ovPruneGuard.append('turn/start', { turn: 2 })
    ovPruneGuard.append('step/start', { turn: 2, step: 1 })
    ovPruneGuard.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('pg-1'), name: 'read', arguments: '{}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    ovPruneGuard.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('pg-1'),
        content: [{ type: 'text', text: 'G'.repeat(500) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    ovPruneGuard.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'bloated '.repeat(200) }], provider: MODEL, model: MODEL })
    expect(await requestError(ctx, makeAgent(ovPruneGuard), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))).toEqual({
      kind: 'retry',
    })

    // Non-Error failure thrown in overflow recovery catch stringifies cleanly.
    const ovStrErr = ctx.sessions.create(brandString<SessionId>('ov-str-err'))
    appendTurn(ovStrErr, 1, 'old text', 'ok', { withHeader: true })
    appendTurn(ovStrErr, 2, 'tail', 'ok')
    ovStrErr.append('turn/start', { turn: 3 })
    engine.stateHandler = () => Promise.reject('plain overflow failure')
    expect(await requestError(ctx, makeAgent(ovStrErr), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))).toBeUndefined()

    // Single huge turn above pressure threshold leaves no compactable range -> returns null.
    const oneHuge = ctx.sessions.create(brandString<SessionId>('one-huge'))
    appendTurn(oneHuge, 1, `Only ${'x '.repeat(900)}`, 'ok', { withHeader: true })
    oneHuge.append('turn/start', { turn: 2 })
    expect(await engine.compactIfNeeded(makeAgent(oneHuge), 'pressure', SIGNAL)).toBeNull()

    // Non-idle status, idle status, non-assistant event, non-overflow request-error, and missing routedTarget return early.
    ctx.emit('agent/status', { agent: ovAgent, status: 'running' })
    ctx.emit('agent/status', { agent: ovAgent, status: 'idle' })
    const untracked = ctx.sessions.create(brandString<SessionId>('untracked'))
    untracked.append('turn/start', { turn: 1 })
    untracked.append('step/start', { turn: 1, step: 1 })
    untracked.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: 'x' }], source: { provider: MODEL, model: MODEL } }),
    }, { surfaceOp: 'append' })
    expect(await requestError(ctx, makeAgent(untracked), new LlmError('other error', 'RATE_LIMIT'))).toBeUndefined()
    expect(await requestError(ctx, makeAgent(untracked), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))).toBeUndefined()

    // Overflow failure without surface progress preserves original error (normal and aborted).
    const ovFail = ctx.sessions.create(brandString<SessionId>('ov-fail'))
    appendTurn(ovFail, 1, 'old text', 'ok', { withHeader: true })
    appendTurn(ovFail, 2, 'tail', 'tail')
    ovFail.append('turn/start', { turn: 3 })
    expect(await requestError(ctx, makeAgent(ovFail), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))).toBeUndefined()
    const ovAc = new AbortController()
    engine.stateHandler = () => {
      ovAc.abort(new Error('cancelled'))
      throw new Error('cancelled')
    }
    expect(await requestError(ctx, makeAgent(ovFail), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE), ovAc.signal)).toBeUndefined()

    // Overflow where inflation guard defers (null) returns next().
    const ovDefer = ctx.sessions.create(brandString<SessionId>('ov-defer'))
    appendTurn(ovDefer, 1, 'short', 'ok', { withHeader: true })
    appendTurn(ovDefer, 2, 'tail', 'ok')
    ovDefer.append('turn/start', { turn: 3 })
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'huge '.repeat(80) }], provider: MODEL, model: MODEL })
    expect(await requestError(ctx, makeAgent(ovDefer), new LlmError('too long', CONTEXT_WINDOW_EXCEEDED_CODE))).toBeUndefined()

    // Pruner brings pressure below threshold -> returns null without calling stateHandler.
    const pruneSaves = ctx.sessions.create(brandString<SessionId>('prune-saves'))
    pruneSaves.append('turn/start', { turn: 1 })
    pruneSaves.append('step/start', { turn: 1, step: 1 })
    pruneSaves.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
    pruneSaves.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('ps-1'), name: 'read', arguments: '{}' }],
        source: { provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    pruneSaves.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('ps-1'),
        content: [{ type: 'text', text: 'P'.repeat(2000) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    pruneSaves.append('step/end', { turn: 1, step: 1 })
    pruneSaves.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    pruneSaves.append('turn/start', { turn: 2 })
    expect(await engine.compactIfNeeded(makeAgent(pruneSaves), 'pressure', SIGNAL)).toBeNull()

    // Concurrent activeCompactions lock throws busy.
    const conc = ctx.sessions.create(brandString<SessionId>('concurrent'))
    appendTurn(conc, 1, `Long ${'c '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(conc, 2, 'tail', 'ok')
    conc.append('turn/start', { turn: 3 })
    const { promise: gate, resolve: releaseGate } = Promise.withResolvers<undefined>()
    engine.stateHandler = async () => {
      await gate
      return { summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL }
    }
    const first = engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(conc))
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(conc))).rejects.toMatchObject({ code: 'busy' })
    releaseGate(undefined)
    await first

    // Non-Error thrown in stub fallback + compaction/end append failure during catch.
    const nonErrStub = ctx.sessions.create(brandString<SessionId>('non-err-stub'))
    appendTurn(nonErrStub, 1, `A ${'a '.repeat(600)}`, `R ${'b '.repeat(200)}`, { withHeader: true })
    appendTurn(nonErrStub, 2, `B ${'c '.repeat(600)}`, `R ${'d '.repeat(200)}`)
    appendTurn(nonErrStub, 3, 'tail', 'ok')
    nonErrStub.append('turn/start', { turn: 4 })
    engine.stubHandler = () => Promise.reject('plain string failure')
    engine.stateHandler = () => ({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL })
    const nonErrRes = await engine.compactIfNeeded(makeAgent(nonErrStub), 'pressure', SIGNAL)
    expect(nonErrRes).not.toBeNull()

    // Throw on compaction/end during normal commit closing (closing === true).
    const closeAfterCommit = ctx.sessions.create(brandString<SessionId>('close-after-commit'))
    appendTurn(closeAfterCommit, 1, `Long ${'x '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(closeAfterCommit, 2, 'tail', 'ok')
    closeAfterCommit.append('turn/start', { turn: 3 })
    failOnAppend(closeAfterCommit, 'compaction/end', 'end after commit broke')
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(closeAfterCommit))).rejects.toThrow(
      'end after commit broke',
    )

    const closeFail = ctx.sessions.create(brandString<SessionId>('close-fail'))
    appendTurn(closeFail, 1, `Long ${'x '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(closeFail, 2, 'tail', 'ok')
    closeFail.append('turn/start', { turn: 3 })
    engine.stateHandler = () => {
      throw new Error('state broke')
    }
    failOnAppend(closeFail, 'compaction/end', 'end append broke')
    await expect(engine.compactRegion(SessionSeq(1), SessionSeq(4), makeAgent(closeFail))).rejects.toThrow('end append broke')

    // Direct transaction edge cases: empty stub/state text, single-line legacy checkpoint,
    // missing seqs, recentStubsContext: 0, whole-surface & selected-span mutations, retry loop failure/abort,
    // and recovery without sourceCommandId.
    const { runRecallableCompactionPass } = await import('@deepseek-ai/dsh-compact-recallable/src/transaction.ts')
    const { recallableCompactionProjectionDefinition } = await import('@deepseek-ai/dsh-compact-recallable/src/projection.ts')
    const edgeSession = ctx.sessions.create(brandString<SessionId>('tx-edge'))
    appendTurn(edgeSession, 1, `Long ${'edge '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(edgeSession, 2, 'tail', 'ok')
    edgeSession.append('turn/start', { turn: 3 })
    // Unmatched start WITHOUT sourceCommandId closed during recoveryMode.
    edgeSession.append('compaction/start', { compactionId: brandString<CompactionId>('cmp-nosrc'), turn: 3 })
    const stubOnlyFooter = formatCheckpointFooter('stub', SessionSeq(88), { start: SessionSeq(1), end: SessionSeq(1) })
    const baseState = {
      ...recallableCompactionProjectionDefinition.init(),
      openTurn: 3,
      unmatchedCompaction: { seq: 0, compactionId: 'cmp-nosrc', turn: 3 },
      latestStateSummarySeq: 999,
      replacementCheckpoints: {
        '99': { kind: 'stub' as const, summarySeq: 88 },
      },
    }
    const edgeNodes = [...edgeSession.surface.nodes]
    vi.spyOn(ctx.sessionQuery, 'readSession').mockResolvedValueOnce({
      session: edgeSession.header,
      inheritedEventCount: SessionLogOffset(0),
      events: [
        {
          type: 'user/message' as const,
          seq: SessionSeq(999),
          time: 0,
          data: createUserMessage({ content: [{ type: 'text', text: '' }], source: { kind: 'user' } }),
          surfaceOp: 'append' as const,
        },
        {
          type: 'system/message' as const,
          seq: SessionSeq(99),
          time: 0,
          data: { turn: 1, step: 1, message: createSystemMessage('sys') },
          surfaceOp: 'append' as const,
        },
      ],
    })
    const edgeRes = await runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => baseState,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => Promise.resolve({
          summary: [{ type: 'text', text: 'st' }],
          provider: MODEL,
          model: MODEL,
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
        recover: () => false,
        warn: () => {},
      },
      edgeSession,
      {
        start: edgeNodes[0]!,
        end: edgeNodes[1]!,
        startIdx: 0,
        endIdx: 1,
        shadowedSeqs: [edgeNodes[0]!, edgeNodes[1]!],
        committedStubs: [{ seq: SessionSeq(99), summarySeq: 88 }],
        surfaceStateSeq: SessionSeq(999),
      },
      makeAgent(edgeSession),
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: true,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 0 },
      },
      SIGNAL,
    )
    expect(edgeRes).not.toBeNull()
    expect(stubOnlyFooter).toContain('checkpoint c88')

    // Cover stripTrailingFooter single-line and multi-line non-footer plus empty compaction/summary.
    for (const fakeStateEvent of [
      {
        type: 'user/message' as const,
        seq: SessionSeq(999),
        time: 0,
        data: createUserMessage({ content: [{ type: 'text', text: 'single line' }], source: { kind: 'user' } }),
        surfaceOp: 'append' as const,
      },
      {
        type: 'user/message' as const,
        seq: SessionSeq(999),
        time: 0,
        data: createUserMessage({ content: [{ type: 'text', text: 'line 1\nline 2' }], source: { kind: 'user' } }),
        surfaceOp: 'append' as const,
      },
      {
        type: 'compaction/summary' as const,
        seq: SessionSeq(999),
        time: 0,
        data: {
          compactionId: brandString<CompactionId>('cmp-empty-sum'),
          summary: [{ type: 'text' as const, text: '' }],
          shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
          shadowedSeqs: [SessionSeq(0)],
          shadowedTokenCount: 0,
          provider: MODEL,
          model: MODEL,
        },
      },
      undefined,
    ]) {
      const en = [...edgeSession.surface.nodes]
      vi.spyOn(ctx.sessionQuery, 'readSession').mockResolvedValueOnce({
        session: edgeSession.header,
        inheritedEventCount: SessionLogOffset(0),
        events: fakeStateEvent === undefined ? [] : [fakeStateEvent],
      })
      await runRecallableCompactionPass(
        {
          meter: ctx.tokenMeter,
          sessionQuery: ctx.sessionQuery,
          readState: () => ({ ...baseState, unmatchedCompaction: null }),
          summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
          summarizeState: () => Promise.resolve({ summary: [{ type: 'text', text: 'st' }], provider: MODEL, model: MODEL }),
          recover: () => false,
          warn: () => {},
        },
        edgeSession,
        {
          start: en[0]!,
          end: en[0]!,
          startIdx: 0,
          endIdx: 0,
          shadowedSeqs: [en[0]!],
          committedStubs: [],
          surfaceStateSeq: SessionSeq(999),
        },
        makeAgent(edgeSession),
        {
          owner: 'current-turn',
          stability: 'whole-surface',
          singleNodeState: true,
          allowDeferOnGuard: false,
          recoveryMode: true,
          budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
        },
        SIGNAL,
      )
    }

    // Direct test of whole-surface change, selected-span invalid range, changed seqs, rewritten node, and retry error.
    const edge2 = ctx.sessions.create(brandString<SessionId>('tx-edge-2'))
    appendTurn(edge2, 1, `Long ${'e '.repeat(120)}`, 'ok', { withHeader: true })
    appendTurn(edge2, 2, 'tail', 'ok')
    edge2.append('turn/start', { turn: 3 })
    const cleanState = {
      ...recallableCompactionProjectionDefinition.init(),
      openTurn: 3,
    }
    const baseRange = {
      start: SessionSeq(1),
      end: SessionSeq(4),
      startIdx: 0,
      endIdx: 1,
      shadowedSeqs: [SessionSeq(1), SessionSeq(4)],
      committedStubs: [],
      surfaceStateSeq: null,
    }
    await expect(runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => cleanState,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => {
          edge2.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'extra' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
          return Promise.resolve({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL })
        },
        recover: () => false,
        warn: () => {},
      },
      edge2,
      baseRange,
      makeAgent(edge2),
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('session surface changed')

    // Selected-span becomes invalid during summarization.
    await expect(runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => cleanState,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => {
          edge2.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'gone' }], source: { kind: 'user' } }), {
            surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) },
            sourceEventSeqs: [SessionSeq(1)],
          })
          return Promise.resolve({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL })
        },
        recover: () => false,
        warn: () => {},
      },
      edge2,
      baseRange,
      makeAgent(edge2),
      {
        owner: 'current-turn',
        stability: 'selected-span',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('no longer valid')

    // Selected-span shadowedSeqs changed (middle node replaced while endpoints stay) and preparePass mismatch.
    const edge3 = ctx.sessions.create(brandString<SessionId>('tx-edge-3'))
    appendTurn(edge3, 1, 'first', 'mid', { withHeader: true })
    appendTurn(edge3, 2, 'end', 'tail')
    edge3.append('turn/start', { turn: 3 })
    const e3State = { ...recallableCompactionProjectionDefinition.init(), openTurn: 3 }
    const e3Nodes = [...edge3.surface.nodes]
    const e3Range = {
      start: e3Nodes[0]!,
      end: e3Nodes[2]!,
      startIdx: 0,
      endIdx: 2,
      shadowedSeqs: e3Nodes.slice(0, 3),
      committedStubs: [],
      surfaceStateSeq: null,
    }
    await expect(runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => e3State,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => {
          edge3.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'replaced-mid' }], source: { kind: 'user' } }), {
            surfaceOp: { op: 'replace', startSeq: e3Nodes[1]!, endSeq: e3Nodes[1]! },
            sourceEventSeqs: [e3Nodes[1]!],
          })
          return Promise.resolve({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL })
        },
        recover: () => false,
        warn: () => {},
      },
      edge3,
      e3Range,
      makeAgent(edge3),
      {
        owner: 'current-turn',
        stability: 'selected-span',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('selected span changed')

    // Selected-span rewritten (meter price changes while seqs stay identical) + retry error before second recover=false.
    const e3Now = [...edge3.surface.nodes]
    const e3NowRange = {
      start: e3Now[0]!,
      end: e3Now[2]!,
      startIdx: 0,
      endIdx: 2,
      shadowedSeqs: e3Now.slice(0, 3),
      committedStubs: [],
      surfaceStateSeq: null,
    }
    let measureCalls = 0
    const fakeMeter = {
      measure: (s: Session) => {
        const real = ctx.tokenMeter.measure(s)
        measureCalls += 1
        if (measureCalls === 2) {
          return { ...real, nodes: real.nodes.map((n, i) => i === 0 ? { ...n, tokens: n.tokens + 1 } : n) }
        }
        return real
      },
      estimateMessage: (m: Parameters<typeof ctx.tokenMeter.estimateMessage>[0]) => ctx.tokenMeter.estimateMessage(m),
    } as typeof ctx.tokenMeter
    await expect(runRecallableCompactionPass(
      {
        meter: fakeMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => e3State,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => Promise.resolve({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL }),
        recover: () => false,
        warn: () => {},
      },
      edge3,
      e3NowRange,
      makeAgent(edge3),
      {
        owner: 'current-turn',
        stability: 'selected-span',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('selected span was rewritten')

    // preparePass mismatch when measured nodes do not match range.shadowedSeqs.
    await expect(runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => e3State,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => Promise.resolve({ summary: [{ type: 'text', text: 'ok' }], provider: MODEL, model: MODEL }),
        recover: () => false,
        warn: () => {},
      },
      edge3,
      { ...e3NowRange, shadowedSeqs: [SessionSeq(999)] },
      makeAgent(edge3),
      {
        owner: 'current-turn',
        stability: 'selected-span',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('changed before summarization')

    // State retry fails twice (first recover=true, second recover=false) and exercises retry catch.
    let retryCount = 0
    await expect(runRecallableCompactionPass(
      {
        meter: ctx.tokenMeter,
        sessionQuery: ctx.sessionQuery,
        readState: () => e3State,
        summarizeStub: () => Promise.resolve({ summary: [{ type: 'text', text: 's' }], provider: MODEL, model: MODEL }),
        summarizeState: () => {
          retryCount += 1
          return Promise.reject(new Error(`state fail ${retryCount}`))
        },
        recover: () => retryCount === 1,
        warn: () => {},
      },
      edge3,
      e3NowRange,
      makeAgent(edge3),
      {
        owner: 'current-turn',
        stability: 'selected-span',
        singleNodeState: true,
        allowDeferOnGuard: false,
        recoveryMode: false,
        budgets: { chunkTokens: 400, stubTokens: 64, stateMaxTokens: 256, recentStubsContext: 2 },
      },
      SIGNAL,
    )).rejects.toThrow('state fail 2')

    // HMR disposal unregisters ctx.compaction cleanly.
    const ctx2 = new Context()
    new LlmRuntime(ctx2)
    new SessionStore(ctx2)
    new SessionProjectionRegistry(ctx2)
    new TokenMeter(ctx2)
    await ctx2.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
    const fiber = await ctx2.plugin(RecallableCompactionEngine, { auto: false })
    expect(ctx2.compaction).toBeInstanceOf(RecallableCompactionEngine)
    await fiber.dispose()
    expect(ctx2.compaction).toBeUndefined()
  })
})
