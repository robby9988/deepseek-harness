/** UIA tool ownership, argument validation, approval, and disposal through the real tool pipeline. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import { WindowsDesktopError } from '../src/error.ts'
import { registerDesktopTools } from '../src/tools.ts'
import type { DesktopInvoke } from '../src/types.ts'

interface FixtureOptions {
  config?: Parameters<typeof resolveDesktopConfig>[0]
  approval?: ApprovalOutcome
  installApproval?: boolean
}

async function fixture(options: FixtureOptions = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>('uia-tools-test'))
  agent.session.append('turn/start', { turn: 1 })
  const requests: ApprovalRequest[] = []
  const decisions: ApprovalOutcome[] = []
  ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'approval/decided') decisions.push(event.data.outcome)
  })
  const approval = options.approval !== undefined || options.installApproval
    ? await ctx.plugin(ApprovalService)
    : undefined
  if (options.approval !== undefined) {
    const outcome = options.approval
    ctx.on('approval/request', (request) => {
      requests.push(request)
      return Promise.resolve(outcome)
    })
  }
  const config = resolveDesktopConfig(options.config ?? { uia: { enabled: true } })
  const invoke = vi.fn<DesktopInvoke>().mockResolvedValue({ acknowledged: true })
  const plugin = ctx.plugin({
    name: 'uia-tools-fixture', inject: ['tools'],
    apply(inner: Context) {
      const lifetime = new AbortController()
      inner.effect(() => () => { lifetime.abort() })
      registerDesktopTools(inner, config, { excel: false, word: false, outlook: false }, invoke, lifetime.signal)
    },
  })
  await plugin
  const call = (name: string, args: Record<string, JsonValue>, signal = new AbortController().signal) =>
    executeToolFixture(ctx, { name, arguments: args, signal, agent, callId: brandString<ToolCallId>('uia-tool-call') })
  return { ctx, agent, plugin, approval, config, invoke, requests, decisions, call }
}

const TARGET = { snapshotId: 'snapshot:opaque-1', elementId: 'element:opaque-1' }
const MUTATIONS = [
  { name: 'windows_uia_invoke', operation: 'uia_invoke', args: TARGET },
  { name: 'windows_uia_set_value', operation: 'uia_set_value', args: { ...TARGET, value: '报告已就绪' } },
] as const

describe('UIA configuration and tool registration', () => {
  it('keeps UIA disabled by default and resolves independent acquisition limits', () => {
    expect(resolveDesktopConfig({}).uia).toEqual({
      enabled: false, backend: 'auto', maxNodes: 256, maxScanNodes: 2048, maxDepth: 12,
      connectionTimeoutMs: 500, transactionTimeoutMs: 2000, snapshotTtlMs: 30_000,
    })
    expect(resolveDesktopConfig({ uia: { enabled: true, maxNodes: 3 } }).uia).toMatchObject({
      enabled: true, maxNodes: 3, maxScanNodes: 2048,
    })
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid UIA node budget %s', (maxNodes) => {
    expect(() => resolveDesktopConfig({ uia: { maxNodes } })).toThrow()
  })

  it('offers no UIA tools without explicit opt-in, including when other mutations are enabled', async () => {
    const f = await fixture({ config: { enableMutations: true } })
    expect(f.ctx.tools.getAll().filter(tool => tool.name.startsWith('windows_uia_'))).toEqual([])
  })

  it('offers only snapshot reads when UIA is enabled without mutations', async () => {
    const f = await fixture()
    expect(f.ctx.tools.getAll().filter(tool => tool.name.startsWith('windows_uia_')).map(tool => tool.name))
      .toEqual(['windows_uia_snapshot'])
    await f.plugin.dispose()
    expect(f.ctx.tools.getAll()).toEqual([])
  })

  it('offers the two action patterns only with mutation opt-in and removes them on unload', async () => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true } })
    expect(f.ctx.tools.getAll().filter(tool => tool.name.startsWith('windows_uia_')).map(tool => tool.name).sort())
      .toEqual(['windows_uia_invoke', 'windows_uia_set_value', 'windows_uia_snapshot'])
    await f.plugin.dispose()
    expect(f.ctx.tools.getAll()).toEqual([])
  })
})

describe('UIA snapshot reads', () => {
  it('returns the canonical structured tree and propagates the calling Agent without asking for approval', async () => {
    const f = await fixture()
    const value = {
      snapshotId: TARGET.snapshotId, windowHandle: '123', processId: 42, truncated: true, reasons: ['max_nodes'],
      nodes: [{
        id: TARGET.elementId, name: '保存', automationId: 'save', className: 'Button', controlType: 50000,
        enabled: true, offscreen: false, password: false,
        bounds: { left: 12, top: 34, width: 80, height: 24 }, patterns: ['invoke'],
      }],
    }
    f.invoke.mockResolvedValueOnce(value)
    expect(await f.call('windows_uia_snapshot', { windowHandle: '123' })).toMatchObject({
      isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }],
    })
    expect(f.invoke).toHaveBeenCalledWith('uia_snapshot', { windowHandle: '123' }, expect.any(AbortSignal), f.agent)
    expect(f.requests).toEqual([])
  })

  it('omits a window handle when the model requests the foreground window', async () => {
    const f = await fixture()
    expect(await f.call('windows_uia_snapshot', {})).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['uia_snapshot', {}])
  })

  it('requires an owning Agent for snapshot reads', async () => {
    const f = await fixture()
    expect(await executeToolFixture(f.ctx, {
      name: 'windows_uia_snapshot', arguments: {}, signal: new AbortController().signal,
      callId: brandString<ToolCallId>('uia-missing-owner'),
    })).toMatchObject({ isError: true, error: { info: { code: 'TOOL_CONTEXT_UNAVAILABLE' } } })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('does not dispatch a pre-cancelled read', async () => {
    const f = await fixture()
    expect(await f.call('windows_uia_snapshot', {}, AbortSignal.abort())).toMatchObject({ isError: true })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each(['', '  ', '12\0x'])('rejects an unusable window handle %j before dispatch', async (windowHandle) => {
    const f = await fixture()
    expect(await f.call('windows_uia_snapshot', { windowHandle })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })
})

describe('UIA action inputs and presentation', () => {
  it.each(MUTATIONS)('presents $name without dispatching or requesting approval', async ({ name, args }) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    expect(f.ctx.tools.get(name)?.presentCall?.(args)).toMatchObject({ card: 'generic', rawInput: args })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('presents snapshots as reads without starting desktop work', async () => {
    const f = await fixture()
    expect(f.ctx.tools.get('windows_uia_snapshot')?.presentCall?.({})).toMatchObject({ card: 'generic', kind: 'read' })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each([
    { snapshotId: '', elementId: TARGET.elementId },
    { snapshotId: '  ', elementId: TARGET.elementId },
    { snapshotId: 'snap\0shot', elementId: TARGET.elementId },
    { snapshotId: "snap';$x", elementId: TARGET.elementId },
    { snapshotId: TARGET.snapshotId, elementId: '' },
    { snapshotId: TARGET.snapshotId, elementId: 'element\0id' },
    { snapshotId: TARGET.snapshotId, elementId: 'element:α/7' },
  ])('rejects unusable opaque ids before approval: %j', async (args) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_uia_invoke', args)).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('preserves opaque ids and allows an empty value without treating it as a missing argument', async () => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    const args = { snapshotId: 'snap_opaque-1.A:2', elementId: 'element:AbC-7.9', value: '' }
    expect(await f.call('windows_uia_set_value', args)).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['uia_set_value', args])
  })

  it('bounds action text and complete UTF-8 arguments before approval', async () => {
    const f = await fixture({
      config: { uia: { enabled: true }, enableMutations: true, maxTextChars: 500, maxRequestBytes: 1024 },
      approval: 'allowed-once',
    })
    for (const value of ['x'.repeat(501), '中'.repeat(400), 'a\0b']) {
      expect(await f.call('windows_uia_set_value', { ...TARGET, value })).toMatchObject({
        isError: true, error: { info: { code: 'INVALID_ARGS' } },
      })
    }
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })
})

describe('UIA mutation approval and lifetime', () => {
  it.each(MUTATIONS)('dispatches $name exactly once after a recorded approval', async ({ name, operation, args }) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call(name, args)).toMatchObject({ isError: false })
    expect(f.invoke).toHaveBeenCalledWith(operation, args, expect.any(AbortSignal), f.agent)
    expect(f.invoke).toHaveBeenCalledOnce()
    expect(f.requests[0]).toMatchObject({ toolName: name, callId: 'uia-tool-call' })
    expect(f.requests[0]?.agent).toBe(f.agent)
    expect(f.decisions).toEqual(['allowed-once'])
  })

  it.each(['rejected', 'cancelled', 'unavailable'] as const)('does not dispatch when approval is %s', async (approval) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval })
    expect(await f.call('windows_uia_invoke', TARGET)).toMatchObject({ isError: true })
    expect(f.invoke).not.toHaveBeenCalled()
    expect(f.decisions).toEqual([approval])
  })

  it.each([false, true])('fails closed without an approval service or answerer (service: %s)', async (installApproval) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, installApproval })
    expect(await f.call('windows_uia_set_value', { ...TARGET, value: 'new' })).toMatchObject({
      isError: true, error: { info: { code: 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('still requires executor approval when pre-execute policy allows the tool', async () => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'rejected' })
    f.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' as const }))
    expect(await f.call('windows_uia_invoke', TARGET)).toMatchObject({ isError: true })
    expect(f.requests).toHaveLength(1)
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('does not ask or dispatch a pre-cancelled action', async () => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_uia_invoke', TARGET, AbortSignal.abort())).toMatchObject({ isError: true })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each(['plugin', 'approval'] as const)('expires pending approval when the %s scope unloads', async (scope) => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, installApproval: true })
    const asked = Promise.withResolvers<ApprovalRequest>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', (request) => {
      asked.resolve(request)
      return answer.promise
    })
    const abort = new AbortController()
    const pending = f.call('windows_uia_invoke', TARGET, abort.signal)
    try {
      const request = await asked.promise
      expect(request.signal?.aborted).toBe(false)
      if (scope === 'plugin') await f.plugin.dispose()
      else await f.approval?.dispose()
      expect(request.signal?.aborted).toBe(true)
      expect(await pending).toMatchObject({ isError: true })
      answer.resolve('allowed-once')
      await answer.promise
      expect(f.invoke).not.toHaveBeenCalled()
      expect(f.decisions).toEqual(['cancelled'])
    } finally {
      abort.abort()
      answer.resolve('cancelled')
      await pending
    }
  })

  it('propagates an uncertain native action outcome without retrying the write', async () => {
    const f = await fixture({ config: { uia: { enabled: true }, enableMutations: true }, approval: 'allowed-once' })
    f.invoke.mockRejectedValueOnce(new WindowsDesktopError('Inspect the target before retrying.', 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN'))
    expect(await f.call('windows_uia_set_value', { ...TARGET, value: 'new' })).toMatchObject({
      isError: true, error: { info: { code: 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN' } },
    })
    expect(f.invoke).toHaveBeenCalledOnce()
    expect(f.decisions).toEqual(['allowed-once'])
  })
})
