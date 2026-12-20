/** Opt-in tool timing preserves execution, cancellation, and scoped observation. */
import { Context, type Events } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import SessionStore, { Session, type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime, {
  defineTool, ToolNotFoundError, type ToolDefinition, type ToolExecutionInput,
  type ToolExecutionMetrics, type ToolExecutionResult, type ToolBatchResult,
} from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest'

async function setup(executionMetrics?: boolean): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, executionMetrics === undefined ? undefined : { executionMetrics })
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

function call(overrides: Partial<ToolExecutionInput> = {}): ToolExecutionInput {
  return {
    callId: brandString<ToolCallId>('call'), name: 'echo', arguments: { text: 'private input' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function echo(): ToolDefinition {
  return defineTool({
    name: 'echo', description: 'Return the supplied text.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) { return args.text },
  })
}

function observe(ctx: Context): ToolExecutionMetrics[] {
  const metrics: ToolExecutionMetrics[] = []
  ctx.on('tools/metrics', (value) => { metrics.push(value) })
  return metrics
}

async function run(pipeline: ToolExecutionPipeline, input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const prepared = await pipeline.prepare(input)
  const dispatched = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  return pipeline.complete(prepared.exec, dispatched)
}

async function agentScope(ctx: Context, name: string): Promise<{ scope: Scope; agent: Agent }> {
  const id = brandString<SessionId>(name)
  const agent = { id, session: Session.create(id) } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, { inject: ['tools'] }))
  return { scope, agent }
}

describe('tool execution metrics', () => {
  it('declares a synchronous observer with no execution arguments', () => {
    expectTypeOf<Parameters<Events['tools/metrics']>>().toEqualTypeOf<[ToolExecutionMetrics]>()
    expectTypeOf<ReturnType<Events['tools/metrics']>>().toEqualTypeOf<undefined>()
    expectTypeOf<() => Promise<void>>().not.toExtend<Events['tools/metrics']>()
  })

  it.each([undefined, false])('performs no timing work when executionMetrics is %s', async (executionMetrics) => {
    const ctx = await setup(executionMetrics)
    ctx.tools.register(echo())
    const observed = observe(ctx)
    const now = vi.spyOn(performance, 'now')
    try {
      const result = await executeToolFixture(ctx, call())
      expect(result).toMatchObject({ isError: false, value: 'private input' })
      expect(observed).toEqual([])
      expect(now).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })

  it('partitions elapsed time and excludes final observers without exposing tool data', async () => {
    const ctx = await setup(true)
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const tool: ToolDefinition = {
        ...echo(),
        async execute() { clock += 13; return 'private output' },
        output: {
          schema: { type: 'string' },
          render() { clock += 17; return [{ type: 'text', text: 'rendered output' }] },
        },
        projectContent() { clock += 29; return [{ type: 'text', text: 'projected output' }] },
        finalizeContent() { clock += 31; return [{ type: 'text', text: 'final output' }] },
      }
      const pipeline = new ToolExecutionPipeline(ctx, { get() { clock += 2; return tool } })
      ctx.on('tools/pre-execute', (_exec, next) => { clock += 7; return next() })
      ctx.on('tools/post-execute', (_exec, _result, next) => { clock += 23; return next() })
      ctx.on('tools/result', () => { clock += 37 })
      ctx.on('tools/metrics', () => { clock += 41 })
      const observed = observe(ctx)
      const prepared = await pipeline.prepare({
        ...call(),
        rootCallId: brandString<ToolCallId>('root'),
        get arguments() { clock += 3; return { text: 'private input' } },
      })
      if (prepared.kind !== 'dispatch') throw new Error('Expected an allowed tool')
      clock += 11
      const dispatched = await pipeline.dispatch(prepared.exec)
      clock += 19
      const result = await pipeline.complete(prepared.exec, dispatched)
      expect(result).toMatchObject({ isError: false, value: 'private output', content: [{ type: 'text', text: 'final output' }] })
      expect(observed).toEqual([{
        toolName: 'echo', callId: 'call', rootCallId: 'root', isError: false, dispatched: true, singleflightHit: false,
        phasesMs: { prepare: 5, policy: 30, dispatch: 15, finalize: 77, settlementWait: 30, total: 157 },
      }])
      expect(clock).toBe(235)
      const metric = observed[0]!
      expect(Object.isFrozen(metric)).toBe(true)
      expect(Object.isFrozen(metric.phasesMs)).toBe(true)
      expect(Reflect.set(metric, 'toolName', 'changed')).toBe(false)
      expect(Reflect.set(metric.phasesMs, 'total', -1)).toBe(false)
      expect(JSON.stringify(metric)).not.toContain('private')
      expect(JSON.stringify(metric)).not.toContain('output')
    } finally {
      now.mockRestore()
    }
  })

  it.each([
    { scenario: 'success', isError: false, dispatched: true },
    { scenario: 'body error', isError: true, dispatched: true },
    { scenario: 'unknown tool', isError: true, dispatched: false },
    { scenario: 'pre-aborted', isError: true, dispatched: false },
    { scenario: 'policy denial', isError: true, dispatched: false },
    { scenario: 'policy failure', isError: true, dispatched: false },
    { scenario: 'guard denial', isError: true, dispatched: false },
    { scenario: 'schema failure', isError: true, dispatched: true },
    { scenario: 'snapshot failure', isError: true, dispatched: false },
    { scenario: 'wrapper failure', isError: true, dispatched: false },
    { scenario: 'post-policy block', isError: true, dispatched: true },
    { scenario: 'finalizer failure', isError: true, dispatched: true },
  ])('emits one final metric for $scenario', async ({ scenario, isError, dispatched }) => {
    const ctx = await setup(true)
    const tool = echo()
    if (scenario === 'body error') tool.execute = async () => { throw new HarnessError('tool failed', 'TEST_FAILURE') }
    if (scenario === 'finalizer failure') tool.finalizeContent = () => { throw new Error('finalizer failed') }
    ctx.tools.register(tool)
    const observed = observe(ctx)
    let settled: ToolExecutionResult | undefined
    ctx.on('tools/result', (_exec, result) => { settled = result })
    ctx.on('tools/pre-execute', async (_exec, next) => {
      if (scenario === 'policy denial') return { kind: 'deny', reason: 'denied' }
      if (scenario === 'policy failure') throw new Error('policy failed')
      return next()
    })
    if (scenario === 'guard denial') ctx.tools.guard(() => 'guard denied')
    ctx.on('tools/execute', async (_exec, next) => {
      if (scenario === 'wrapper failure') throw new Error('wrapper failed')
      return next()
    })
    ctx.on('tools/post-execute', async (_exec, _result, next) => {
      if (scenario === 'post-policy block') return { kind: 'block', feedback: [{ type: 'text', text: 'blocked' }] }
      return next()
    })
    const input = call({
      name: scenario === 'unknown tool' ? 'missing' : 'echo',
      signal: scenario === 'pre-aborted' ? AbortSignal.abort() : new AbortController().signal,
      arguments: scenario === 'schema failure' ? { text: 7 }
        : scenario === 'snapshot failure' ? { text: () => undefined }
          : { text: 'private input' },
    })
    const result = await executeToolFixture(ctx, input)
    expect(result).toBe(settled)
    expect(result.isError).toBe(isError)
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ toolName: input.name, callId: 'call', rootCallId: 'call', isError, dispatched })
    const phases = observed[0]!.phasesMs
    expect(phases.total).toBeCloseTo(phases.prepare + phases.policy + phases.dispatch + phases.finalize + phases.settlementWait, 8)
    for (const duration of Object.values(phases)) expect(duration).toBeGreaterThanOrEqual(0)
  })

  it('reports registry refusal before policy with no dispatched body', async () => {
    const ctx = await setup(true)
    const observed = observe(ctx)
    const before = vi.fn()
    ctx.on('tools/pre-execute', (_exec, next) => { before(); return next() })
    const pipeline = new ToolExecutionPipeline(ctx, { get: () => echo(), reject: () => new ToolNotFoundError('echo', ['run_code']) })
    const result = await run(pipeline, call())
    expect(result.error?.info?.code).toBe('UNKNOWN_TOOL')
    expect(before).not.toHaveBeenCalled()
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ isError: true, dispatched: false })
    expect(observed[0]!.phasesMs.policy).toBe(0)
    expect(observed[0]!.phasesMs.dispatch).toBe(0)
  })

  it('contains synchronous and asynchronous metric observer failures and still notifies later listeners', async () => {
    const ctx = await setup(true)
    ctx.tools.register(echo())
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    try {
      ctx.on('tools/metrics', () => { throw new Error('sync metric observer failed') })
      ctx.on('tools/metrics', () => Promise.reject(new Error('async metric observer failed')) as never)
      const observed = observe(ctx)
      const result = await executeToolFixture(ctx, call())
      await Promise.resolve()
      expect(result).toMatchObject({ isError: false, value: 'private input' })
      expect(observed).toHaveLength(1)
      expect(warn.mock.calls.map(args => String(args[0]))).toEqual(expect.arrayContaining([
        expect.stringContaining('sync metric observer failed'),
        expect.stringContaining('async metric observer failed'),
      ]))
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('scopes observations to the caller and removes disposed listeners', async () => {
    const ctx = await setup(true)
    ctx.tools.register(echo())
    const first = await agentScope(ctx, 'first-agent')
    const second = await agentScope(ctx, 'second-agent')
    const globalMetrics = observe(ctx)
    const firstMetrics = observe(first.scope.ctx)
    const secondMetrics = observe(second.scope.ctx)
    await executeToolFixture(ctx, call({ agent: first.agent }))
    await executeToolFixture(ctx, call({ agent: second.agent }))
    await executeToolFixture(ctx, call())
    expect([globalMetrics.length, firstMetrics.length, secondMetrics.length]).toEqual([3, 1, 1])
    await first.scope.dispose()
    await executeToolFixture(ctx, call({ agent: first.agent }))
    expect([globalMetrics.length, firstMetrics.length, secondMetrics.length]).toEqual([4, 1, 1])
  })

  it('contains metric listener-resolution failure without changing or republishing the result', async () => {
    const ctx = await setup(true)
    ctx.tools.register(echo())
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    const observed = observe(ctx)
    let resultEvents = 0
    ctx.on('tools/result', () => { resultEvents++ })
    ctx.on('internal/dispatch', (_mode, name) => {
      if (name === 'tools/metrics') throw new Error('metric dispatch failed')
    })
    try {
      const result = await executeToolFixture(ctx, call())
      expect(result).toMatchObject({ isError: false, value: 'private input' })
      expect(resultEvents).toBe(1)
      expect(observed).toEqual([])
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('metric dispatch failed'))
    } finally {
      warn.mockRestore()
    }
  })

  it('waits for a cancelled body to settle before publishing its failure metric', async () => {
    const ctx = await setup(true)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const tool = echo()
    tool.execute = async () => { entered.resolve(undefined); await release.promise; return 'late success' }
    ctx.tools.register(tool)
    const observed = observe(ctx)
    const pending = executeToolFixture(ctx, call({ signal: controller.signal }))
    try {
      await entered.promise
      controller.abort()
      expect(observed).toEqual([])
      release.resolve(undefined)
      const result = await pending
      expect(result.error?.info?.code).toBe('ABORTED')
      expect(observed).toHaveLength(1)
      expect(observed[0]).toMatchObject({ isError: true, dispatched: true })
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([pending])
    }
  })

  it('attributes out-of-order dispatch completion to settlement waiting and preserves batch order', async () => {
    const ctx = await setup(true)
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    onTestFinished(() => { now.mockRestore() })
    const release = Promise.withResolvers<undefined>()
    const secondDispatched = Promise.withResolvers<undefined>()
    const tool = echo()
    tool.isConcurrencySafe = () => true
    tool.execute = async (_args, exec) => {
      if (exec.callId === 'first') await release.promise
      return exec.callId
    }
    ctx.tools.register(tool)
    const pipeline = new ToolExecutionPipeline(ctx, { get: () => tool })
    const dispatch = pipeline.dispatch.bind(pipeline)
    const dispatchObservation = vi.spyOn(pipeline, 'dispatch').mockImplementation(async (exec) => {
      const outcome = await dispatch(exec)
      if (exec.callId === 'second') secondDispatched.resolve(undefined)
      return outcome
    })
    const observed = observe(ctx)
    const pending = executeToolBatch({
      calls: ['first', 'second'].map(id => ({ type: 'tool-call' as const, id: brandString<ToolCallId>(id), name: 'echo', arguments: '{"text":"input"}' })),
      signal: new AbortController().signal,
    }, pipeline)
    try {
      await secondDispatched.promise
      expect(observed).toEqual([])
      clock = 50
      release.resolve(undefined)
      const result = await pending
      expect(result.results.map(value => value.callId)).toEqual(['first', 'second'])
      expect(result.results.map(value => value.result.value)).toEqual(['first', 'second'])
      expect(observed.map(value => value.callId)).toEqual(['first', 'second'])
      expect(observed[0]!.phasesMs.dispatch).toBe(50)
      expect(observed[0]!.phasesMs.settlementWait).toBe(0)
      expect(observed[1]!.phasesMs.dispatch).toBe(0)
      expect(observed[1]!.phasesMs.settlementWait).toBe(50)
      expect(observed.map(value => value.phasesMs.total)).toEqual([50, 50])
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([pending])
      dispatchObservation.mockRestore()
      now.mockRestore()
    }
  })

  it('leaves durable tool events and result values unchanged when enabled', async () => {
    const outcomes: ToolBatchResult[] = []
    const histories: SessionEvent[][] = []
    for (const enabled of [false, true]) {
      const ctx = await setup(enabled)
      await ctx.plugin(SessionStore)
      const id = brandString<SessionId>(`session-${enabled}`)
      const agent = { id, session: ctx.sessions.create(id) } as Agent
      const history: SessionEvent[] = []
      ctx.on('session/event', (_session, event) => { history.push(event) })
      ctx.tools.register(echo())
      const metrics = observe(ctx)
      outcomes.push(await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('call'), name: 'echo', arguments: '{"text":"input"}' }],
        signal: new AbortController().signal, agent, log: { turn: 1, step: 1 },
      }))
      histories.push(history)
      expect(metrics).toHaveLength(enabled ? 1 : 0)
    }
    expect(outcomes[1]).toEqual(outcomes[0])
    // Separate executions mint distinct timestamps and result-message IDs.
    const stableHistories = histories.map(history => history.map((event) => {
      const { time: _time, ...stable } = event
      if (event.type !== 'tool/result') return stable
      const { id: _id, ...message } = event.data.message
      return { ...stable, data: { ...event.data, message } }
    }))
    expect(stableHistories[1]).toEqual(stableHistories[0])
    expect(histories[1]!.map(event => event.type)).toEqual(['tool/call', 'tool/result'])
  })
})
