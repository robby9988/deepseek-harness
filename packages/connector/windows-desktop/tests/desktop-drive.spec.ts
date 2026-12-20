/** Real Agent/tool event ownership; only the PowerShell transport is replaced. */
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import type { PersistentPwshCommand } from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { registerDesktopDrive } from '../src/desktop-drive.ts'
import { registerDesktopTools } from '../src/tools.ts'
import { resolveDesktopConfig } from '../src/config.ts'
import type { DesktopInvoke } from '../src/types.ts'

async function fixture() {
  const ctx = new Context()
  onTestFinished(async () => { vi.restoreAllMocks(); await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  let sequence = 0
  const create = () => harness.create(brandString<SessionId>(`desktop-drive-${++sequence}`))
  const owner = await create()
  const invoke = vi.fn<DesktopInvoke>().mockResolvedValue({ snapshotId: 's:1', windowHandle: '0x2a', nodes: [{ id: 'e:1', name: '报告' }] })
  const decoded: { owner: Agent; script: string; ttl: number | undefined }[] = []
  const resets: Agent[] = []
  const fresh = new Map<Agent, boolean>()
  let ready = true
  let updated = true
  let transfer: (() => void | Promise<void>) | undefined
  const plugin = await ctx.plugin({
    name: 'desktop-drive-fixture', inject: ['tools'],
    apply(scope: Context) {
      registerDesktopDrive(scope, { maxSnapshotBytes: 4096, snapshotTtlMs: 30_000 })
      registerDesktopTools(
        scope, resolveDesktopConfig({ uia: { enabled: true }, enableMutations: true }),
        { excel: false, word: false, outlook: false }, invoke, new AbortController().signal,
      )
      scope.tools.register(defineTool({
        name: 'desktop_test_shell', description: 'Exercise the real pre-command lifecycle.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(_args, exec) {
          const agent = exec.agent
          if (agent === undefined) throw new Error('Fixture requires an Agent')
          let encoded = ''
          const synchronize = async (script: string): Promise<string> => {
            const chunk = /\+= '([A-Za-z0-9+/=]*)'/.exec(script)?.[1]
            if (chunk !== undefined) { encoded += chunk; await transfer?.() }
            if (script.includes('ScriptBlock')) {
              const ttl = /\) (\d+)$/.exec(script)?.[1]
              decoded.push({ owner: agent, script: Buffer.from(encoded, 'base64').toString('utf8'), ttl: ttl === undefined ? undefined : Number(ttl) })
              encoded = ''
              return ready ? `DSH_DESKTOP_DRIVE_READY\n${updated ? 'DSH_DESKTOP_DRIVE_UPDATED\n' : '[exit code: 1]'}` : 'unavailable'
            }
            return ''
          }
          const run: PersistentPwshCommand = {
            owner: agent, sessionId: brandString<TerminalSessionId>(agent.session.id), exec,
            signal: exec.signal, fresh: fresh.get(agent) ?? true, initialize: synchronize, synchronize,
            reset: async () => { resets.push(agent); fresh.set(agent, true) },
          }
          fresh.set(agent, false)
          return scope.waterfall('pwsh-persistent/command', run, async () => 'delegated')
        },
      }))
    },
  })
  const call = (name: string, args: Record<string, JsonValue> = {}, agent = owner) => executeToolFixture(ctx, {
    name, arguments: args, agent, signal: new AbortController().signal, callId: brandString<ToolCallId>(`drive-call-${++sequence}`),
  })
  return { ctx, owner, create, invoke, plugin, call, decoded, resets, fresh,
    setReady: (value: boolean) => { ready = value }, setUpdated: (value: boolean) => { updated = value },
    setTransfer: (value: (() => void | Promise<void>) | undefined) => { transfer = value },
  }
}

describe('desktop drive observation lifetime', () => {
  it('isolates Agent observations, installs once and clears even a rejected action', async () => {
    const f = await fixture()
    expect(await f.call('windows_uia_snapshot')).toMatchObject({ isError: false })
    expect(await f.call('desktop_test_shell')).toMatchObject({ isError: false, value: 'delegated' })
    expect(f.decoded).toHaveLength(2)
    expect(f.decoded[1]?.script).toContain(".Update('42'")
    await f.call('desktop_test_shell')
    expect(f.decoded).toHaveLength(2)
    const other = await f.create()
    await f.call('desktop_test_shell', {}, other)
    expect(f.decoded).toHaveLength(3)
    expect(f.decoded[2]?.owner).toBe(other)
    expect(f.decoded[2]?.script).not.toContain('.Update(')
    await f.call('windows_uia_invoke', { snapshotId: 's:1', elementId: 'e:1' })
    await f.call('desktop_test_shell')
    expect(f.decoded.at(-1)?.script).toContain('.Clear()')
    await f.owner.ctx.fiber.dispose()
    expect(f.resets).toEqual([f.owner])
    await f.plugin.dispose()
    expect(f.resets).toEqual([f.owner, other])
  })

  it('rechecks expiry after transferring a snapshot instead of extending its lifetime', async () => {
    const f = await fixture()
    let clock = 100
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    await f.call('desktop_test_shell')
    await f.call('windows_uia_snapshot')
    f.setTransfer(() => { clock = 40_100 })
    await f.call('desktop_test_shell')
    expect(f.decoded.findLast(value => value.ttl !== undefined)?.ttl).toBe(0)
    expect(f.decoded.at(-1)?.script).toContain('.Clear()')
  })

  it('rejects oversized results and resets failed or already-used sessions before delegation', async () => {
    const f = await fixture()
    f.invoke.mockResolvedValueOnce({ snapshotId: 's:1', windowHandle: '42', nodes: [{ name: 'x'.repeat(5000) }] })
    await f.call('windows_uia_snapshot')
    f.fresh.set(f.owner, false)
    expect(await f.call('desktop_test_shell')).toHaveProperty('value', expect.stringContaining('restarted'))
    expect(f.decoded).toEqual([])
    f.setReady(false)
    expect(await f.call('desktop_test_shell')).toHaveProperty('value', expect.stringContaining('unavailable'))
    expect(f.resets).toEqual([f.owner, f.owner])
    expect(f.decoded).toHaveLength(1)
  })

  it('does not delegate or retain a failed synchronization', async () => {
    const f = await fixture()
    await f.call('desktop_test_shell')
    await f.call('windows_uia_snapshot')
    f.setUpdated(false)
    expect(await f.call('desktop_test_shell')).toHaveProperty('value', expect.stringContaining('synchronization failed'))
    expect(f.resets).toEqual([f.owner])
  })

  it('clears a snapshot superseded while its chunks are in flight', async () => {
    const f = await fixture()
    await f.call('desktop_test_shell')
    await f.call('windows_uia_snapshot')
    f.setTransfer(async () => {
      f.setTransfer(undefined)
      f.invoke.mockResolvedValueOnce({ snapshotId: 's:2', windowHandle: '43', nodes: [] })
      expect(await f.call('windows_uia_snapshot')).toMatchObject({ isError: false })
    })
    expect(await f.call('desktop_test_shell')).toMatchObject({ value: 'delegated' })
    expect(f.decoded.at(-2)?.script).toContain(".Update('42'")
    expect(f.decoded.at(-1)?.script).toContain('.Clear()')
    await f.call('desktop_test_shell')
    expect(f.decoded.at(-1)?.script).toContain(".Update('43'")
  })
})
