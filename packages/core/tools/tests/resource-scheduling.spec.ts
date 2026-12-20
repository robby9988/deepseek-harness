/** Native-batch resource ordering through policy, dispatch, and ordered settlement. */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import Tools, { defineTool, TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

/** Fixture output depends on its own call identity, making ordering observable. */
function resourceTool(
  name: string,
  accessMode: 'read' | 'write',
  execute: (key: string, exec: ToolRunContext) => Promise<string>,
  lockKeys: (args: { key: string }) => readonly string[] = args => [`fixture:${args.key}`],
): ToolDefinition {
  return defineTool({
    name, description: 'resource scheduler fixture',
    parameters: { key: { type: 'string', required: true } },
    accessMode, lockKeys,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: args => ({ resource: args.key }),
    },
    execute: (args, exec) => execute(args.key, exec),
  })
}

function call(id: string, name: string, key = 'a'): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(id), name, arguments: JSON.stringify({ key }) }
}

async function setup(resourceScheduling = true): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools, { resourceScheduling })
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

describe('native batch resource scheduling', () => {
  it('overlaps readers and disjoint writers while retaining input-order results', async () => {
    const ctx = await setup()
    const readerGates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()]
    const writerStarted = Promise.withResolvers<undefined>()
    const otherStarted = Promise.withResolvers<undefined>()
    const starts: string[] = []
    const posts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      const id = brandString<SessionId>('resource-scheduling-log')
      const session = Session.create(id)
      // The batch only reads identity and Session; live Agent behavior is exercised by the Loader suite.
      const agent = { id, session } as Agent
      ctx.tools.register(resourceTool('read', 'read', async (_key, exec) => {
        starts.push(exec.callId)
        await readerGates[exec.callId === 'r1' ? 0 : 1]!.promise
        return exec.callId
      }))
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'wa') writerStarted.resolve(undefined)
        else otherStarted.resolve(undefined)
        return exec.callId
      }))
      const firstPost = Promise.withResolvers<undefined>()
      ctx.on('tools/post-execute', async (exec, _result, next) => {
        posts.push(exec.callId)
        if (exec.callId === 'r1') firstPost.resolve(undefined)
        return next()
      })
      pending = ctx.tools.execute({
        calls: [call('r1', 'read'), call('r2', 'read'), call('wa', 'write'), call('wb', 'write', 'b')],
        signal: new AbortController().signal, agent, log: { turn: 1, step: 1 },
      })
      await otherStarted.promise
      expect(starts).toEqual(['r1', 'r2', 'wb'])
      readerGates[0]!.resolve(undefined)
      await firstPost.promise
      expect(starts).not.toContain('wa')
      readerGates[1]!.resolve(undefined)
      await writerStarted.promise
      const result = await pending
      expect(result.results.map(item => item.result.value)).toEqual(['r1', 'r2', 'wa', 'wb'])
      expect(posts).toEqual(['r1', 'r2', 'wa', 'wb'])
      expect(session.snapshotEvents().filter(event => event.type === 'tool/result').map(event => ({
        callId: event.data.message.toolCallId, meta: event.data.meta,
      }))).toEqual([
        { callId: 'r1', meta: { resource: 'a' } }, { callId: 'r2', meta: { resource: 'a' } },
        { callId: 'wa', meta: { resource: 'a' } }, { callId: 'wb', meta: { resource: 'b' } },
      ])
    } finally {
      for (const gate of readerGates) gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('holds same-resource writers until the prior post-policy has completed', async () => {
    const ctx = await setup()
    const bodyGate = Promise.withResolvers<undefined>()
    const postGate = Promise.withResolvers<undefined>()
    const postEntered = Promise.withResolvers<undefined>()
    const otherEntered = Promise.withResolvers<undefined>()
    const starts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'first') await bodyGate.promise
        if (exec.callId === 'other') otherEntered.resolve(undefined)
        return exec.callId
      }))
      ctx.on('tools/post-execute', async (exec, _result, next) => {
        if (exec.callId === 'first') { postEntered.resolve(undefined); await postGate.promise }
        return next()
      })
      pending = ctx.tools.execute({
        calls: [call('first', 'write'), call('second', 'write'), call('other', 'write', 'b')],
        signal: new AbortController().signal,
      })
      await otherEntered.promise
      bodyGate.resolve(undefined)
      await postEntered.promise
      expect(starts).toEqual(['first', 'other'])
      postGate.resolve(undefined)
      expect((await pending).results.every(item => !item.result.isError)).toBe(true)
      expect(starts).toEqual(['first', 'other', 'second'])
    } finally {
      bodyGate.resolve(undefined)
      postGate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('denies a queued write before resource acquisition and still admits another reader', async () => {
    const ctx = await setup()
    const gate = Promise.withResolvers<undefined>()
    const secondReader = Promise.withResolvers<undefined>()
    const writes = vi.fn()
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('read', 'read', async (_key, exec) => {
        if (exec.callId === 'second') secondReader.resolve(undefined)
        await gate.promise
        return exec.callId
      }))
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => { writes(); return exec.callId }))
      ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'write'
        ? { kind: 'deny', reason: 'write denied', info: { name: 'FixturePolicy', code: 'FIXTURE_DENIED' } }
        : next())
      pending = ctx.tools.execute({
        calls: [call('first', 'read'), call('denied', 'write'), call('second', 'read')],
        signal: new AbortController().signal,
      })
      await secondReader.promise
      expect(writes).not.toHaveBeenCalled()
      gate.resolve(undefined)
      expect((await pending).results[1]?.result).toMatchObject({
        isError: true, error: { info: { name: 'FixturePolicy', code: 'FIXTURE_DENIED' } },
      })
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('returns before-dispatch cancellation for a waiting lease and drains active bodies', async () => {
    const ctx = await setup()
    const controller = new AbortController()
    const gate = Promise.withResolvers<undefined>()
    const otherEntered = Promise.withResolvers<undefined>()
    const starts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'other') otherEntered.resolve(undefined)
        await gate.promise
        return exec.callId
      }))
      pending = ctx.tools.execute({
        calls: [call('first', 'write'), call('queued', 'write'), call('other', 'write', 'b'), call('skipped', 'write', 'c')],
        signal: controller.signal, maxParallelToolCalls: 3,
      })
      await otherEntered.promise
      controller.abort(new Error('stop this batch'))
      const settled = vi.fn()
      void pending.then(settled)
      await Promise.resolve(undefined)
      expect(settled).not.toHaveBeenCalled()
      expect(starts).toEqual(['first', 'other'])
      gate.resolve(undefined)
      expect((await pending).results.map(item => item.result.error?.info?.code)).toEqual([
        TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH,
      ])
      expect(starts).toEqual(['first', 'other'])
    } finally {
      controller.abort()
      gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('reclassifies after policy and drains earlier work before a new global barrier', async () => {
    const ctx = await setup()
    const firstGate = Promise.withResolvers<undefined>()
    const barrierGate = Promise.withResolvers<undefined>()
    const barrierPrepared = Promise.withResolvers<undefined>()
    const barrierEntered = Promise.withResolvers<undefined>()
    let globalWrite = false
    const order: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('read', 'read', async (_key, exec) => {
        order.push(`body:${exec.callId}`)
        if (exec.callId === 'first') await firstGate.promise
        return exec.callId
      }))
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        order.push(`body:${exec.callId}`)
        barrierEntered.resolve(undefined)
        await barrierGate.promise
        return exec.callId
      }, () => globalWrite ? [] : ['fixture:b']))
      ctx.on('tools/pre-execute', (exec, next) => {
        order.push(`pre:${exec.callId}`)
        if (exec.callId === 'barrier') { globalWrite = true; barrierPrepared.resolve(undefined) }
        return next()
      })
      ctx.on('tools/post-execute', (exec, _result, next) => { order.push(`post:${exec.callId}`); return next() })
      pending = ctx.tools.execute({
        calls: [call('first', 'read'), call('barrier', 'write'), call('last', 'read', 'c')],
        signal: new AbortController().signal,
      })
      await barrierPrepared.promise
      expect(order).not.toContain('body:barrier')
      firstGate.resolve(undefined)
      await barrierEntered.promise
      expect(order.indexOf('post:first')).toBeLessThan(order.indexOf('body:barrier'))
      expect(order).not.toContain('pre:last')
      barrierGate.resolve(undefined)
      await pending
      expect(order.indexOf('post:barrier')).toBeLessThan(order.indexOf('pre:last'))
    } finally {
      firstGate.resolve(undefined)
      barrierGate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('skips execution wrappers when a reclassified barrier is cancelled while draining siblings', async () => {
    const ctx = await setup()
    const controller = new AbortController()
    const reader = Promise.withResolvers<string>()
    const reclassified = Promise.withResolvers<undefined>()
    const wrapped: string[] = []
    let globalWrite = false
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('read', 'read', () => reader.promise))
      ctx.tools.register(resourceTool('write', 'write', async () => 'written', () => {
        if (!globalWrite) return ['fixture:b']
        reclassified.resolve(undefined)
        return []
      }))
      ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.callId === 'barrier') globalWrite = true
        return next()
      })
      ctx.on('tools/execute', (exec, next) => {
        wrapped.push(exec.callId)
        return next()
      })
      pending = ctx.tools.execute({
        calls: [call('first', 'read'), call('barrier', 'write')], signal: controller.signal,
      })
      await reclassified.promise
      controller.abort()
      reader.resolve('read')
      expect((await pending).results.map(item => item.result.error?.info?.code)).toEqual([
        TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH,
      ])
      expect(wrapped).toEqual(['first'])
    } finally {
      reader.resolve('read')
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('recomputes specific resource keys after policy before joining the pool', async () => {
    const ctx = await setup()
    const gate = Promise.withResolvers<undefined>()
    const otherEntered = Promise.withResolvers<undefined>()
    let key = 'fixture:b'
    const starts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('read', 'read', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'other') otherEntered.resolve(undefined)
        else await gate.promise
        return exec.callId
      }))
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        return exec.callId
      }, () => [key]))
      ctx.on('tools/pre-execute', (exec, next) => { if (exec.name === 'write') key = 'fixture:a'; return next() })
      pending = ctx.tools.execute({
        calls: [call('first', 'read'), call('changed', 'write'), call('other', 'read', 'b')],
        signal: new AbortController().signal,
      })
      await otherEntered.promise
      expect(starts).toEqual(['first', 'other'])
      gate.resolve(undefined)
      await pending
      expect(starts).toEqual(['first', 'other', 'changed'])
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('keeps the old exclusive behavior when resource scheduling is disabled', async () => {
    const ctx = await setup(false)
    const gate = Promise.withResolvers<undefined>()
    const firstEntered = Promise.withResolvers<undefined>()
    const starts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'first') { firstEntered.resolve(undefined); await gate.promise }
        return exec.callId
      }))
      pending = ctx.tools.execute({
        calls: [call('first', 'write'), call('second', 'write', 'b')],
        signal: new AbortController().signal,
      })
      await firstEntered.promise
      expect(starts).toEqual(['first'])
      gate.resolve(undefined)
      await pending
      expect(starts).toEqual(['first', 'second'])
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it('owns leases per batch so a nested batch can settle under its parent call', async () => {
    const ctx = await setup()
    try {
      ctx.tools.register(resourceTool('inner', 'write', async (_key, exec) => exec.callId))
      ctx.tools.register(resourceTool('outer', 'write', async () => {
        const nested = await ctx.tools.execute({ calls: [call('inner', 'inner')], signal: new AbortController().signal })
        const value = nested.results[0]?.result.value
        if (typeof value !== 'string') throw new Error('nested fixture did not return its string value')
        return value
      }))
      const result = await ctx.tools.execute({ calls: [call('outer', 'outer')], signal: new AbortController().signal })
      expect(result.results[0]?.result).toMatchObject({ isError: false, value: 'inner' })
    } finally { await ctx.fiber.dispose() }
  })

  it('preserves argument diagnostics for malformed and empty model JSON', async () => {
    const ctx = await setup()
    const execute = vi.fn(async (_key: string, exec: ToolRunContext) => exec.callId)
    try {
      ctx.tools.register(resourceTool('read', 'read', execute))
      const result = await ctx.tools.execute({
        calls: [{ ...call('malformed', 'read'), arguments: '{' }, { ...call('empty', 'read'), arguments: '' }],
        signal: new AbortController().signal,
      })
      expect(result.results.map(item => item.result.error?.info?.code)).toEqual(['INVALID_ARGS', 'INVALID_ARGS'])
      expect(execute).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('records skipped results after an aborted global-write barrier', async () => {
    const ctx = await setup()
    const controller = new AbortController()
    const gate = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('global', 'write', async (_key, exec) => {
        entered.resolve(undefined)
        await gate.promise
        return exec.callId
      }, () => []))
      pending = ctx.tools.execute({
        calls: [call('first', 'global'), call('skipped', 'global')], signal: controller.signal,
      })
      await entered.promise
      controller.abort()
      gate.resolve(undefined)
      expect((await pending).results.map(item => item.result.error?.info?.code)).toEqual([
        TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH,
      ])
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })

  it.each(['dispatch', 'complete'] as const)('drains active work and cancels waiting leases after a %s failure', async (phase) => {
    const ctx = await setup()
    const firstGate = Promise.withResolvers<undefined>()
    const otherGate = Promise.withResolvers<undefined>()
    const otherEntered = Promise.withResolvers<undefined>()
    const failureEntered = Promise.withResolvers<undefined>()
    const failure = new Error(`fixture ${phase} failure`)
    const starts: string[] = []
    let pending: ReturnType<typeof ctx.tools.execute> | undefined
    try {
      ctx.tools.register(resourceTool('write', 'write', async (_key, exec) => {
        starts.push(exec.callId)
        if (exec.callId === 'first') await firstGate.promise
        if (exec.callId === 'other') { otherEntered.resolve(undefined); await otherGate.promise }
        return exec.callId
      }))
      const executor = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) }, { resourceScheduling: true })
      if (phase === 'dispatch') {
        const dispatch = executor.dispatch.bind(executor)
        vi.spyOn(executor, 'dispatch').mockImplementation(async (exec) => {
          if (exec.callId === 'first') { await firstGate.promise; failureEntered.resolve(undefined); throw failure }
          return dispatch(exec)
        })
      } else {
        const complete = executor.complete.bind(executor)
        vi.spyOn(executor, 'complete').mockImplementation(async (exec, outcome) => {
          if (exec.callId === 'first') { failureEntered.resolve(undefined); throw failure }
          return complete(exec, outcome)
        })
      }
      pending = executeToolBatch({
        calls: [call('first', 'write'), call('queued', 'write'), call('other', 'write', 'b')],
        signal: new AbortController().signal,
      }, executor)
      const rejected = expect(pending).rejects.toMatchObject({ cause: failure, partial: { results: [] } })
      const settled = vi.fn()
      void pending.then(settled, settled)
      await otherEntered.promise
      firstGate.resolve(undefined)
      await failureEntered.promise
      expect(settled).not.toHaveBeenCalled()
      otherGate.resolve(undefined)
      await rejected
      await expect(pending).rejects.toBeInstanceOf(ToolBatchExecutionError)
      expect(starts).not.toContain('queued')
      const recovery = await ctx.tools.execute({ calls: [call('recovery', 'write')], signal: new AbortController().signal })
      expect(recovery.results[0]?.result.isError).toBe(false)
    } finally {
      firstGate.resolve(undefined)
      otherGate.resolve(undefined)
      await Promise.allSettled([pending])
      await ctx.fiber.dispose()
    }
  })
})
