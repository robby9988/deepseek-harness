/** Prepared reads retain each caller's policy, cancellation, and output ownership. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError, type ToolCallBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ToolsService, { defineTool, type Config, type ToolDefinition, type ToolExecutionMetrics } from '../src/index.ts'
import { ToolExecutionPipeline } from '../src/pipeline.ts'
import { ToolReadSingleflight } from '../src/singleflight.ts'

const contexts: Context[] = []
const releases: (() => void)[] = []
const batches: Promise<unknown>[] = []
const signal = new AbortController().signal
const readScope = {}

/** Observe batch rejection immediately and keep ownership until teardown joins it. */
function startBatch(ctx: Context, input: Parameters<ToolsService['execute']>[0]): ReturnType<ToolsService['execute']> {
  const pending = ctx.tools.execute(input)
  batches.push(pending.then(() => undefined, () => undefined))
  return pending
}

/** Release provider barriers even when a test assertion fails before its normal release. */
function heldCompletion<T>(cleanupValue: T): PromiseWithResolvers<T> {
  const held = Promise.withResolvers<T>()
  releases.push(() => { held.resolve(cleanupValue) })
  return held
}

/** Cancellation-only provider fixtures must also reach quiescence on assertion failure. */
function ownedController(): AbortController {
  const owner = new AbortController()
  releases.push(() => { owner.abort() })
  return owner
}

async function setup(config: Config = { singleflight: true, executionMetrics: true }): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService, config)
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

function call(id: string, args: object = {}): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(id), name: 'read', arguments: JSON.stringify(args) }
}

function readTool(run: (signal: AbortSignal) => Promise<string>): ToolDefinition {
  return defineTool({
    name: 'read', description: '', parameters: {}, accessMode: 'read', isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: (_args, exec) => run(exec.signal),
    prepareRead: async () => ({ scope: readScope, key: 'provider-scope', run }),
  })
}

/** Observe acquisition admission while leaving the real coordinator and pipeline intact. */
function onJoin(): Promise<void> {
  const joined = Promise.withResolvers<undefined>()
  // oxlint-disable-next-line typescript/unbound-method -- the spy reapplies the original receiver
  const join = ToolReadSingleflight.prototype.join
  vi.spyOn(ToolReadSingleflight.prototype, 'join').mockImplementation(function (this: ToolReadSingleflight, ...args) {
    const participation = join.apply(this, args)
    if (participation.hit) joined.resolve(undefined)
    return participation
  })
  return joined.promise
}

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await Promise.allSettled(batches.splice(0))
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

describe('prepared read pipeline', () => {
  it.each([undefined, false])('keeps original execute when singleflight is %s', async (singleflight) => {
    const ctx = await setup(singleflight === undefined ? {} : { singleflight })
    const execute = vi.fn(async () => 'ordinary')
    const prepareRead = vi.fn(async () => ({ scope: readScope, key: 'scope', run: async () => 'shared' }))
    ctx.tools.register({ ...readTool(execute), execute, prepareRead })
    const result = await startBatch(ctx, { calls: [call('first'), call('second')], signal })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(prepareRead).not.toHaveBeenCalled()
    expect(result.results.map(item => item.result)).toMatchObject([{ value: 'ordinary' }, { value: 'ordinary' }])
  })

  it('prepares every caller, shares only acquisition, and independently applies policies and metrics', async () => {
    const ctx = await setup()
    const completion = heldCompletion<string>('fixture cleanup')
    const run = vi.fn(() => completion.promise)
    const tool = readTool(run)
    const prepareRead = vi.spyOn(tool, 'prepareRead')
    ctx.tools.register(tool)
    const pre: string[] = []
    const around: string[] = []
    const post: string[] = []
    const resultIds: string[] = []
    const metrics: ToolExecutionMetrics[] = []
    ctx.on('tools/pre-execute', (exec, next) => { pre.push(exec.callId); return next() })
    ctx.on('tools/execute', (exec, next) => { around.push(exec.callId); return next() })
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      post.push(exec.callId)
      await next()
      return { kind: 'accept', content: [{ type: 'text', text: `result for ${exec.callId}` }] }
    })
    ctx.on('tools/result', (exec) => { resultIds.push(exec.callId) })
    ctx.on('tools/metrics', (metric) => { metrics.push(metric) })
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first', { a: 1, b: 2 }), call('second', { b: 2, a: 1 })], signal })
    await joined
    expect(prepareRead).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledOnce()
    completion.resolve('shared')
    const result = await pending
    expect(pre).toEqual(['first', 'second'])
    expect(around).toEqual(['first', 'second'])
    expect(post).toEqual(['first', 'second'])
    expect(resultIds).toEqual(['first', 'second'])
    expect(result.results.map(item => item.result.content)).toEqual([
      [{ type: 'text', text: 'result for first' }], [{ type: 'text', text: 'result for second' }],
    ])
    expect(metrics.map(metric => [metric.callId, metric.singleflightHit])).toEqual([['first', false], ['second', true]])
  })

  it('does not prepare or join a caller denied by its own policy', async () => {
    const ctx = await setup()
    const prepareRead = vi.fn(async () => ({ scope: readScope, key: 'scope', run: async () => 'allowed' }))
    ctx.tools.register({ ...readTool(async () => 'unused'), prepareRead })
    ctx.on('tools/pre-execute', (exec, next) => exec.callId === 'denied'
      ? Promise.resolve({ kind: 'deny', reason: 'caller denied' })
      : next())
    const result = await startBatch(ctx, { calls: [call('allowed'), call('denied')], signal })
    expect(prepareRead).toHaveBeenCalledOnce()
    expect(result.results).toMatchObject([
      { callId: 'allowed', result: { isError: false, value: 'allowed' } },
      { callId: 'denied', result: { isError: true, error: { message: 'caller denied' } } },
    ])
  })

  it.each([undefined, 'write'] as const)('does not prepare a tool without an explicit read declaration (%s)', async (accessMode) => {
    const ctx = await setup()
    const tool = readTool(async () => 'ordinary')
    const { accessMode: _read, ...rest } = tool
    const prepareRead = vi.fn(async () => ({ scope: readScope, key: 'scope', run: async () => 'unexpected' }))
    ctx.tools.register({ ...rest, ...accessMode === undefined ? {} : { accessMode }, prepareRead })
    const result = await startBatch(ctx, { calls: [call('ordinary')], signal })
    expect(result.results[0]?.result).toMatchObject({ value: 'ordinary' })
    expect(prepareRead).not.toHaveBeenCalled()
  })

  it('uses ordinary execution when an explicit read has no preparation callback', async () => {
    const ctx = await setup()
    const tool = readTool(async () => 'ordinary')
    delete tool.prepareRead
    ctx.tools.register(tool)
    expect((await startBatch(ctx, { calls: [call('ordinary')], signal })).results[0]?.result).toMatchObject({ value: 'ordinary' })
  })

  it('keeps direct and program-style pipelines without options on ordinary execution', async () => {
    const ctx = await setup()
    const execute = vi.fn(async () => 'ordinary')
    const prepareRead = vi.fn(async () => ({ scope: readScope, key: 'scope', run: async () => 'unexpected' }))
    const tool = { ...readTool(execute), execute, prepareRead }
    const pipeline = new ToolExecutionPipeline(ctx, { get: () => tool })
    const schema = Object.freeze({ name: tool.name, description: 'Program-bound read.', parameters: {} })
    const prepared = await pipeline.prepare({ callId: brandString<ToolCallId>('direct'), name: tool.name, arguments: {}, signal, schema })
    if (prepared.kind !== 'dispatch') throw new Error('expected dispatch')
    expect(prepared.exec.schema).toBe(schema)
    const result = await pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec))
    expect(result).toMatchObject({ value: 'ordinary' })
    expect(prepareRead).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith({}, prepared.exec)
  })

  it('keeps concurrent batches on separate acquisitions', async () => {
    const ctx = await setup()
    const bothStarted = Promise.withResolvers<undefined>()
    const completion = heldCompletion<string>('fixture cleanup')
    let acquisitions = 0
    ctx.tools.register(readTool(() => {
      acquisitions += 1
      if (acquisitions === 2) bothStarted.resolve(undefined)
      return completion.promise
    }))
    const first = startBatch(ctx, { calls: [call('first')], signal })
    const second = startBatch(ctx, { calls: [call('second')], signal })
    await bothStarted.promise
    completion.resolve('value')
    await Promise.all([first, second])
    expect(acquisitions).toBe(2)
  })

  it('keeps a cancelled around-policy caller separate from an allowed follower', async () => {
    const ctx = await setup()
    const firstController = ownedController()
    const completion = heldCompletion<string>('fixture cleanup')
    let acquisitionSignal!: AbortSignal
    ctx.tools.register(readTool((shared) => { acquisitionSignal = shared; return completion.promise }))
    ctx.on('tools/execute', (exec, next) => {
      if (exec.callId === 'first') exec.signal = firstController.signal
      return next()
    })
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal })
    await joined
    firstController.abort(new Error('one caller timed out'))
    expect(acquisitionSignal.aborted).toBe(false)
    completion.resolve('shared')
    const result = await pending
    expect(result.results).toMatchObject([
      { callId: 'first', result: { isError: true, error: { info: { code: 'ABORTED' } } } },
      { callId: 'second', result: { isError: false, value: 'shared' } },
    ])
  })

  it('does not finish a cancelled batch before its shared acquisition drains', async () => {
    const ctx = await setup()
    const controller = ownedController()
    const completion = heldCompletion<string>('fixture cleanup')
    let acquisitionSignal!: AbortSignal
    ctx.tools.register(readTool((shared) => { acquisitionSignal = shared; return completion.promise }))
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal: controller.signal })
    const settled = vi.fn()
    void pending.then(settled, settled)
    await joined
    controller.abort()
    await Promise.resolve(undefined)
    expect(acquisitionSignal.aborted).toBe(true)
    expect(settled).not.toHaveBeenCalled()
    completion.resolve('drained')
    expect((await pending).results.map(item => item.result)).toMatchObject([
      { isError: true, error: { info: { code: 'ABORTED' } } }, { isError: true, error: { info: { code: 'ABORTED' } } },
    ])
  })

  it('classifies a shared abort reason for callers with different around-policy reasons', async () => {
    const ctx = await setup()
    const firstController = ownedController()
    const secondController = ownedController()
    ctx.tools.register(readTool(shared => new Promise((_resolve, reject) => {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise the provider forwarding the shared signal's reason
      shared.addEventListener('abort', () => { reject(shared.reason) }, { once: true })
    })))
    ctx.on('tools/execute', (exec, next) => {
      exec.signal = exec.callId === 'first' ? firstController.signal : secondController.signal
      return next()
    })
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal })
    await joined
    firstController.abort(new Error('first deadline'))
    secondController.abort(new Error('second deadline'))
    expect((await pending).results.map(item => item.result)).toMatchObject([
      { isError: true, error: { info: { code: 'ABORTED' } } },
      { isError: true, error: { info: { code: 'ABORTED' } } },
    ])
  })

  it('preserves a structured shared provider failure after all callers cancel', async () => {
    const ctx = await setup()
    const controller = ownedController()
    ctx.tools.register(readTool(shared => new Promise((_resolve, reject) => {
      shared.addEventListener('abort', () => { reject(new HarnessError('provider failed', 'PROVIDER_FAILURE')) }, { once: true })
    })))
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal: controller.signal })
    await joined
    controller.abort()
    expect((await pending).results.map(item => item.result)).toMatchObject([
      { isError: true, error: { info: { code: 'PROVIDER_FAILURE' } } },
      { isError: true, error: { info: { code: 'PROVIDER_FAILURE' } } },
    ])
  })

  it('preserves an unrelated undefined provider rejection for a cancelled participant', async () => {
    const ctx = await setup()
    const firstController = ownedController()
    const completion = heldCompletion<string>('fixture cleanup')
    ctx.tools.register(readTool(() => completion.promise))
    ctx.on('tools/execute', (exec, next) => {
      if (exec.callId === 'first') exec.signal = firstController.signal
      return next()
    })
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal })
    await joined
    firstController.abort()
    completion.reject(undefined)
    const result = await pending
    expect(result.results.map(item => item.result.isError)).toEqual([true, true])
    expect(result.results.map(item => item.result.error?.info)).toEqual([undefined, undefined])
  })

  it('does not join work when a caller cancels during its own preparation', async () => {
    const ctx = await setup()
    const controller = ownedController()
    const run = vi.fn(async () => 'unexpected')
    ctx.tools.register({ ...readTool(run), prepareRead: async () => {
      controller.abort()
      return { scope: readScope, key: 'scope', run }
    } })
    const result = await startBatch(ctx, { calls: [call('cancelled')], signal: controller.signal })
    expect(result.results[0]?.result).toMatchObject({ isError: true, error: { info: { code: 'ABORTED' } } })
    expect(run).not.toHaveBeenCalled()
  })

  it('snapshots a shared value once before independent validation and rendering', async () => {
    const ctx = await setup()
    const completion = heldCompletion<unknown>(null)
    let reads = 0
    const render = vi.fn((_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }])
    const tool: ToolDefinition = {
      name: 'read', description: '', parameters: {}, accessMode: 'read', isConcurrencySafe: () => true,
      output: { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        render: (args, value) => render(args, value as { message: string }),
      },
      execute: () => completion.promise,
      prepareRead: async () => ({ scope: readScope, key: 'scope', run: () => completion.promise }),
    }
    ctx.tools.register(tool)
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal })
    await joined
    completion.resolve({ get message() { reads += 1; return `read ${reads}` } })
    const result = await pending
    expect(reads).toBe(1)
    expect(render).toHaveBeenCalledTimes(2)
    expect(result.results.map(item => item.result)).toMatchObject([{ value: { message: 'read 1' } }, { value: { message: 'read 1' } }])
    const values = result.results.map(item => item.result.value)
    expect(values[0]).not.toBe(values[1])
    expect(values.every(value => Object.isFrozen(value))).toBe(true)
  })

  it.each([undefined, { negativeZero: -0 }])('classifies non-lossless shared output as invalid (%j)', async (value) => {
    const ctx = await setup()
    const completion = heldCompletion<unknown>(null)
    ctx.tools.register({ ...readTool(async () => 'unused'), prepareRead: async () => ({ scope: readScope, key: 'scope', run: () => completion.promise }) })
    const joined = onJoin()
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], signal })
    await joined
    completion.resolve(value)
    expect((await pending).results.map(item => item.result)).toMatchObject([
      { isError: true, error: { info: { code: 'INVALID_TOOL_OUTPUT' } } },
      { isError: true, error: { info: { code: 'INVALID_TOOL_OUTPUT' } } },
    ])
  })

  it('rejects negative-zero arguments before preparing a read', async () => {
    const ctx = await setup()
    const prepareRead = vi.fn(async () => ({ scope: readScope, key: 'scope', run: async () => 'unused' }))
    ctx.tools.register({ ...readTool(async () => 'unused'), prepareRead })
    const result = await startBatch(ctx, { calls: [{ ...call('invalid'), arguments: '{"n":-0}' }], signal })
    expect(result.results[0]?.result).toMatchObject({ isError: true })
    expect(prepareRead).not.toHaveBeenCalled()
  })
})
