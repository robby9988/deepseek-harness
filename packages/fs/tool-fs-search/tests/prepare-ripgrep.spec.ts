/** Provider identity follows directory authorization and remains captured for acquisition. */
import { Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SubprocessRuntime, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { prepareRipgrep } from '../src/search-core.ts'

it('reports a withdrawn provider as a per-call search start failure', async () => {
  const ctx = new Context()
  const callId = brandString<ToolCallId>('withdrawn-provider')
  const exec: ToolExecution = {
    callId, rootCallId: callId, name: 'glob', arguments: {},
    signal: new AbortController().signal,
    token: Symbol('withdrawn-provider') as ToolExecutionToken,
  }
  try {
    await expect(prepareRipgrep(ctx, exec, 'glob', ['--files'], 1_000_000, 3_000, 64 * 1024)).rejects.toMatchObject({
      name: 'SearchError', code: 'SEARCH_FAILED',
      message: 'glob could not start its search command (ripgrep launch failed)',
      cause: { name: 'TypeError' },
    })
  } finally {
    await ctx.fiber.dispose()
  }
})

it('captures a raw provider after directory access and retains it across later replacement', async () => {
  const ctx = new Context()
  const directory = Promise.withResolvers<string>()
  const ensure = vi.fn(() => directory.promise)
  ctx.provide('workingDirectory', { ensure })
  const first = { spawn: vi.fn(() => { throw new Error('withdrawn before authorization') }) }
  const capturedFailure = new Error('captured provider')
  const second = { spawn: vi.fn((_spec: SubprocessSpawnSpec) => { throw capturedFailure }) }
  const third = { spawn: vi.fn(() => { throw new Error('installed after preparation') }) }
  const withdrawFirst = ctx.provide('subprocess', first)
  const callId = brandString<ToolCallId>('provider-replacement')
  const exec: ToolExecution = {
    callId, rootCallId: callId, name: 'glob', arguments: {},
    signal: new AbortController().signal,
    token: Symbol('provider-replacement') as ToolExecutionToken,
    agent: {} as Agent,
  }
  try {
    const preparing = prepareRipgrep(ctx, exec, 'glob', ['--files'], 1_000_000, 3_000, 64 * 1024)
    expect(ensure).toHaveBeenCalledWith(exec.agent, exec.signal)
    withdrawFirst()
    const withdrawSecond = ctx.provide('subprocess', second)
    directory.resolve(process.cwd())
    const prepared = await preparing
    expect(prepared.scope).toBe(second)
    expect(prepared.workdir).toBe(process.cwd())
    withdrawSecond()
    ctx.provide('subprocess', third)
    await expect(prepared.run(exec.signal)).rejects.toMatchObject({ code: 'SEARCH_FAILED', cause: capturedFailure })
    expect(second.spawn).toHaveBeenCalledOnce()
    expect(second.spawn.mock.calls[0]?.[0].cwd).toBe(process.cwd())
    expect(first.spawn).not.toHaveBeenCalled()
    expect(third.spawn).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('retains the consumer intercept when invoking the captured provider', async () => {
  class InterceptedSubprocess extends SubprocessRuntime {
    override async resolveExecutable(command: string): Promise<string> { return command }
    override async terminalEnvironment() { return { platform: 'windows' as const } }
    override spawnTerminal(): Promise<never> { throw new Error('search does not allocate terminals') }
    override spawn(): never {
      const intercept: { readonly source?: string } = this[symbols.resolveIntercept]()
      throw new Error(`spawn source: ${String(intercept.source)}`)
    }
  }
  const ctx = new Context()
  const callId = brandString<ToolCallId>('provider-intercept')
  const exec: ToolExecution = {
    callId, rootCallId: callId, name: 'glob', arguments: {},
    signal: new AbortController().signal, token: Symbol('provider-intercept') as ToolExecutionToken,
  }
  try {
    await ctx.plugin(InterceptedSubprocess)
    const caller = ctx.extend({ [Context.intercept]: { subprocess: { source: 'search consumer' } } })
    const prepared = await prepareRipgrep(caller, exec, 'glob', ['--files'], 1_000_000, 3_000, 64 * 1024)
    await expect(prepared.run(exec.signal)).rejects.toMatchObject({
      code: 'SEARCH_FAILED', cause: { message: 'spawn source: search consumer' },
    })
  } finally {
    await ctx.fiber.dispose()
  }
})
