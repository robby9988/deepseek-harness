/** Real plugin ownership of distinct Office/UIA workers across multiple Agents. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import * as Desktop from '../src/index.ts'
import UiaSubprocessFixture from './fixtures/uia/subprocess.ts'

async function fixture(options: ConstructorParameters<typeof UiaSubprocessFixture>[1] = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(UiaSubprocessFixture, options)
  if (!(ctx.subprocess instanceof UiaSubprocessFixture)) throw new Error('Missing UIA external peer')
  const peer = ctx.subprocess
  const mount = () => ctx.plugin(Desktop, resolveDesktopConfig({ uia: { enabled: true, backend: 'native' } }))
  const call = (agent: Agent, name: string, args: Record<string, JsonValue>) => executeToolFixture(ctx, {
    agent, name, arguments: args, signal: new AbortController().signal,
    callId: brandString<ToolCallId>('uia-lifecycle-call'),
  })
  return { ctx, harness, peer, mount, call }
}

describe('UIA and Office worker ownership', () => {
  it.each([
    { options: { hostNodeWorkers: false }, code: 'WINDOWS_DESKTOP_UNAVAILABLE', operations: [] },
    {
      options: { capability: 'invalid' as const }, code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR',
      operations: ['capabilities', 'uia_capabilities'],
    },
  ])('refuses invalid startup with $code before publishing tools', async ({ options, code, operations }) => {
    const f = await fixture(options)
    await expect(f.mount()).rejects.toMatchObject({ code })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.operations).toEqual(operations)
    expect(f.peer.started).toBe(operations.length)
    expect(f.peer.exited).toBe(f.peer.started)
    await f.ctx.fiber.dispose()
    expect(f.peer.activeAtProviderDisposal).toBe(0)
    expect(f.peer.waitsAtProviderDisposal).toBe(f.peer.started)
  })

  it('closes both kinds for one Agent while another Agent retains its own workers', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const first = await f.harness.create(brandString<SessionId>('uia-first'))
    const second = await f.harness.create(brandString<SessionId>('uia-second'))
    for (const agent of [first, second]) {
      expect(await f.call(agent, 'windows_desktop_query', { query: 'processes' })).toMatchObject({ isError: false })
      expect(await f.call(agent, 'windows_uia_snapshot', {})).toMatchObject({ isError: false })
    }
    expect(f.peer.started).toBe(6)
    expect(f.peer.exited).toBe(2)
    expect(f.peer.launches.filter(launch => launch.office)).toHaveLength(3)
    expect(f.peer.launches.filter(launch => !launch.office)).toHaveLength(3)

    await first.ctx.fiber.dispose()
    expect(f.peer.exited).toBe(4)
    expect(await f.call(second, 'windows_desktop_query', { query: 'processes' })).toMatchObject({ isError: false })
    expect(await f.call(second, 'windows_uia_snapshot', {})).toMatchObject({ isError: false })
    expect(f.peer.started).toBe(6)

    await second.ctx.fiber.dispose()
    expect(f.peer.exited).toBe(6)
    await plugin.dispose()
    expect(f.ctx.tools.getAll()).toEqual([])
    await f.ctx.fiber.dispose()
    expect(f.peer.activeAtProviderDisposal).toBe(0)
    expect(f.peer.waitsAtProviderDisposal).toBe(6)
  })

  it('joins both worker kinds on plugin unload before the Agent or provider is disposed', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const agent = await f.harness.create(brandString<SessionId>('uia-plugin-unload'))
    expect(await f.call(agent, 'windows_desktop_query', { query: 'processes' })).toMatchObject({ isError: false })
    expect(await f.call(agent, 'windows_uia_snapshot', {})).toMatchObject({ isError: false })
    expect(f.peer.started).toBe(4)
    expect(f.peer.exited).toBe(2)
    await plugin.dispose()
    expect(f.peer.exited).toBe(4)
    expect(f.ctx.tools.getAll()).toEqual([])
    await agent.ctx.fiber.dispose()
    expect(f.peer.exited).toBe(4)
    await f.ctx.fiber.dispose()
    expect(f.peer.activeAtProviderDisposal).toBe(0)
    expect(f.peer.waitsAtProviderDisposal).toBe(4)
  })
})
