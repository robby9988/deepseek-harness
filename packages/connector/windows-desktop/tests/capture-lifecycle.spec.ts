/** Capture startup admission and managed worker ownership alongside Office and UI Automation. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import * as Desktop from '../src/index.ts'
import UiaSubprocessFixture from './fixtures/uia/subprocess.ts'

afterEach(() => vi.restoreAllMocks())

async function fixture(options: ConstructorParameters<typeof UiaSubprocessFixture>[1] = {}, attachments = true) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-capture-lifecycle-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  if (attachments) await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
    provider: 'capture-test', id: 'vision', name: 'Vision', inputModalities: ['text', 'image'],
  })
  await ctx.plugin(UiaSubprocessFixture, options)
  if (!(ctx.subprocess instanceof UiaSubprocessFixture)) throw new Error('Missing Windows external peer')
  const peer = ctx.subprocess
  const mount = (capture = true) => ctx.plugin(Desktop, resolveDesktopConfig({
    uia: { enabled: true }, capture: { enabled: capture },
  }))
  const call = (agent: Agent) => executeToolFixture(ctx, {
    agent, name: 'windows_capture_window', arguments: { windowHandle: '0x65', processId: 42 },
    signal: new AbortController().signal, callId: brandString<ToolCallId>('capture-lifecycle-call'),
  })
  return { ctx, harness, peer, mount, call }
}

describe('window capture worker lifecycle', () => {
  it.each([
    { options: { hostNodeWorkers: false }, attachments: true, code: 'WINDOWS_DESKTOP_UNAVAILABLE', starts: 0 },
    { options: {}, attachments: false, code: 'WINDOWS_DESKTOP_UNAVAILABLE', starts: 0 },
    { options: { captureCapability: 'invalid' as const }, attachments: true, code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR', starts: 3 },
    { options: { captureCapability: 'unavailable' as const }, attachments: true, code: 'WINDOWS_DESKTOP_UNAVAILABLE', starts: 3 },
  ])('refuses explicit capture without its capabilities: $code ($starts probes)', async ({ options, attachments, code, starts }) => {
    const f = await fixture(options, attachments)
    await expect(f.mount()).rejects.toMatchObject({ code })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.started).toBe(starts)
    expect(f.peer.exited).toBe(starts)
    await f.ctx.fiber.dispose()
    expect(f.peer.activeAtProviderDisposal).toBe(0)
    expect(f.peer.waitsAtProviderDisposal).toBe(starts)
  })

  it('preserves the PowerShell UIA path without capture services when capture is disabled', async () => {
    const f = await fixture({ hostNodeWorkers: false, captureCapability: 'unavailable' }, false)
    await f.mount(false)
    expect(f.ctx.tools.get('windows_capture_window')).toBeUndefined()
    expect(f.ctx.tools.get('windows_uia_snapshot')).toBeDefined()
    expect(f.peer.operations).toEqual(['capabilities', 'uia_capabilities'])
    expect(f.peer.launches.some(launch => launch.capture)).toBe(false)
    expect(f.peer.launches[1]?.uiaBackend).toBe('powershell')
  })

  it('reuses each Agent capture worker and joins it independently of other Agents', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const first = await f.harness.create(brandString<SessionId>('capture-first'), { provider: 'capture-test', model: 'vision' })
    const second = await f.harness.create(brandString<SessionId>('capture-second'), { provider: 'capture-test', model: 'vision' })
    expect(f.peer.started).toBe(3)
    expect(f.peer.exited).toBe(3)
    expect(await f.call(first)).toMatchObject({ isError: false })
    expect(await f.call(first)).toMatchObject({ isError: false })
    expect(await f.call(second)).toMatchObject({ isError: false })
    expect(f.peer.started).toBe(5)
    expect(f.peer.exited).toBe(3)
    expect(f.peer.launches.filter(launch => launch.capture)).toHaveLength(3)

    await first.ctx.fiber.dispose()
    expect(f.peer.exited).toBe(4)
    expect(await f.call(second)).toMatchObject({ isError: false })
    expect(f.peer.started).toBe(5)
    await plugin.dispose()
    expect(f.peer.exited).toBe(5)
    expect(f.ctx.tools.getAll()).toEqual([])
    await f.ctx.fiber.dispose()
    expect(f.peer.activeAtProviderDisposal).toBe(0)
    expect(f.peer.waitsAtProviderDisposal).toBe(5)
  })
})
