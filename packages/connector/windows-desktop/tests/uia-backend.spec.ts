/** Startup-only UIA backend selection through the real plugin and managed worker protocol. */
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import * as Desktop from '../src/index.ts'
import UiaSubprocessFixture from './fixtures/uia/subprocess.ts'

afterEach(() => vi.restoreAllMocks())

async function fixture(options: ConstructorParameters<typeof UiaSubprocessFixture>[1] = {},
  backend: 'auto' | 'native' | 'powershell' = 'auto') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(UiaSubprocessFixture, options)
  if (!(ctx.subprocess instanceof UiaSubprocessFixture)) throw new Error('Missing external UIA process fixture')
  const peer = ctx.subprocess
  const mount = () => ctx.plugin(Desktop, resolveDesktopConfig({ uia: { enabled: true, backend } }))
  const snapshot = async () => {
    const agent = await harness.create(brandString<SessionId>('uia-backend-owner'))
    return executeToolFixture(ctx, {
      agent, name: 'windows_uia_snapshot', arguments: {}, signal: new AbortController().signal,
      callId: brandString<ToolCallId>('uia-backend-read'),
    })
  }
  return { ctx, peer, mount, snapshot }
}

function replaceNativeOutput(peer: UiaSubprocessFixture, transform: (text: string) => string, failExit = false): void {
  const spawn = peer.spawn.bind(peer)
  vi.spyOn(peer, 'spawn').mockImplementation((spec) => {
    const child = spawn(spec)
    if (spec.argv.includes('-EncodedCommand')) return child
    if (child.stdout === undefined) throw new Error('Native fixture omitted its protocol output')
    const output = new PassThrough()
    child.stdout.on('data', (chunk: Buffer) => { output.write(transform(chunk.toString('utf8'))) })
    child.stdout.on('end', () => { output.end() })
    onTestFinished(() => { output.destroy() })
    return { ...child, stdout: output, ...(failExit ? { waitForExit: async () => false } : {}) }
  })
}

describe('UIA backend selection', () => {
  it('prefers native when its startup probe succeeds', async () => {
    const f = await fixture()
    await f.mount()
    expect(await f.snapshot()).toMatchObject({ isError: false })
    expect(f.peer.operations).toEqual(['capabilities', 'uia_capabilities', 'uia_snapshot'])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native', 'native'])
  })

  it.each([
    { backend: 'auto' as const, options: { hostNodeWorkers: false } },
    { backend: 'powershell' as const, options: {} },
    { backend: 'powershell' as const, options: { hostNodeWorkers: false } },
  ])('uses $backend PowerShell without requiring a host-local Node worker', async ({ backend, options }) => {
    const f = await fixture(options, backend)
    await f.mount()
    expect(await f.snapshot()).toMatchObject({ isError: false })
    expect(f.peer.operations).toEqual(['capabilities', 'uia_capabilities', 'uia_snapshot'])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'powershell', 'powershell'])
  })

  it('joins an unavailable native probe before selecting PowerShell for later requests', async () => {
    const f = await fixture({ capability: 'unavailable' })
    const spawn = f.peer.spawn.bind(f.peer)
    vi.spyOn(f.peer, 'spawn').mockImplementation((spec) => {
      if (spec.argv.includes('-MTA')) expect(f.peer.exited).toBe(f.peer.started)
      return spawn(spec)
    })
    await f.mount()
    expect(f.peer.started).toBe(3)
    expect(f.peer.exited).toBe(3)
    expect(await f.snapshot()).toMatchObject({ isError: false })
    expect(f.peer.operations).toEqual(['capabilities', 'uia_capabilities', 'uia_capabilities', 'uia_snapshot'])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native', 'powershell', 'powershell'])
  })

  it('keeps explicit native startup failure visible without selecting another backend', async () => {
    const f = await fixture({ capability: 'unavailable' }, 'native')
    await expect(f.mount()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE' })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })

  it.each([
    { name: 'malformed JSON', output: () => 'not-json\n', code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' },
    {
      name: 'remote timeout',
      output: (text: string) => text.replace('WINDOWS_DESKTOP_UNAVAILABLE', 'WINDOWS_DESKTOP_TIMEOUT'),
      code: 'WINDOWS_DESKTOP_TIMEOUT',
    },
    {
      name: 'access denial',
      output: (text: string) => text.replace('WINDOWS_DESKTOP_UNAVAILABLE', 'WINDOWS_DESKTOP_ACCESS_DENIED'),
      code: 'WINDOWS_DESKTOP_ACCESS_DENIED',
    },
  ])('does not reinterpret $name as native unavailability', async ({ output, code }) => {
    const f = await fixture({ capability: 'unavailable' })
    replaceNativeOutput(f.peer, output)
    await expect(f.mount()).rejects.toMatchObject({ code })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })

  it('refuses a malformed native capability response without falling back', async () => {
    const f = await fixture({ capability: 'invalid' })
    await expect(f.mount()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })

  it('blocks fallback when native exit cannot be confirmed', async () => {
    const f = await fixture({ capability: 'unavailable' })
    const spawn = f.peer.spawn.bind(f.peer)
    vi.spyOn(f.peer, 'spawn').mockImplementation((spec) => {
      const child = spawn(spec)
      return spec.argv.includes('-EncodedCommand') ? child : { ...child, waitForExit: async () => false }
    })
    await expect(f.mount()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })

  it.each([
    { failExit: false, code: 'WINDOWS_DESKTOP_DISPOSED' },
    { failExit: true, code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' },
  ])('preserves $code when cancelling a pending native probe without starting PowerShell', async ({ failExit, code }) => {
    const f = await fixture({ capability: 'unavailable' })
    const requested = Promise.withResolvers<undefined>()
    replaceNativeOutput(f.peer, () => { requested.resolve(undefined); return '' }, failExit)
    const plugin = f.mount()
    const reported: unknown[] = []
    f.ctx.logger.exporter({
      export(message) {
        if (message.type === 'error' && message.fiber?.deref() === plugin.ctx.fiber) reported.push(message.args[0])
      },
    })
    const pending = Promise.resolve(plugin)
    await requested.promise
    await plugin.dispose()
    await pending
    expect(reported).toContainEqual(expect.objectContaining({ code }))
    if (failExit) expect(reported).not.toContainEqual(expect.objectContaining({ code: 'WINDOWS_DESKTOP_DISPOSED' }))
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })

  it('does not switch backend after a native read fails during normal use', async () => {
    const f = await fixture()
    await f.mount()
    replaceNativeOutput(f.peer, text => text.replace('"ok":true', '"ok":false,"error":{"code":"WINDOWS_DESKTOP_UNAVAILABLE","message":"Native worker failed during the read."}'))
    expect(await f.snapshot()).toMatchObject({ isError: true })
    expect(f.peer.operations).toEqual(['capabilities', 'uia_capabilities', 'uia_snapshot'])
    expect(f.peer.launches.map(launch => launch.uiaBackend)).toEqual([undefined, 'native', 'native'])
    expect(f.peer.started).toBe(f.peer.exited)
  })
})
