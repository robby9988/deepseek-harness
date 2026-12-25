/**
 * The insights namespace under non-owner callers: the Gateway decides the two
 * Session-addressed reads per Session and the three global reads on `global`,
 * refuses a malformed Session identity before asking `remoteAccess`, and never
 * reaches the provider for a refused call.
 */

import { Context } from '@deepseek-ai/cordis'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService, { type RemoteAccessBinding, type RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { FleetLineageResult } from '@deepseek-ai/dsh-session-insights'
import type { PeerId, PeerScope, Principal, RemoteAccessResource } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import InsightsController from '../src/index.ts'
import { fakeInsights } from './fake-insights.ts'
import { SESSION } from './fixtures.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only non-owner caller shared by the access specs. */
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

const OWNER: Principal = { kind: 'owner' }
const GUEST: Principal = { kind: 'test-guest', guest: 'insights-controller' }
const PRIVATE = brandString<SessionId>('private-session')
const GLOBAL = { kind: 'global' } as const
const GLOBAL_READS = ['insights/getOverview', 'insights/getDaySessions', 'insights/listPricingCatalog'] as const
const SESSION_READS = ['insights/inspectContext', 'insights/getFleet'] as const

const LISTER: RemoteAccessRole<'global'> = { name: 'test:insights-lister', resource: 'global', actions: [...GLOBAL_READS] }
const READER: RemoteAccessRole<'session'> = { name: 'test:insights-reader', resource: 'session', actions: [...SESSION_READS] }

const roots: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

function peer(ctx: Context, principal: Principal): PeerScope {
  return {
    id: brandString<PeerId>('insights-access-peer'), ctx, principal, interactions: 'answer',
    signal: new AbortController().signal, dispose: async () => {},
  }
}

async function harness(): Promise<{
  readonly ctx: Context
  readonly fake: ReturnType<typeof fakeInsights>
  /** The guest's bindings; edits apply from the next Remote call. */
  readonly held: RemoteAccessBinding[]
}> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(InsightsController)
  const fake = fakeInsights()
  ctx.provide('sessionInsights', fake)
  await ctx.plugin(TypertGatewayService)
  const held: RemoteAccessBinding[] = []
  ctx.remoteAccess.registerPolicy('test-guest', { bindings: () => held })
  return { ctx, fake, held }
}

/** Invoke `insights/<method>` through the Gateway as `principal`. */
function call(ctx: Context, principal: Principal, method: string, args: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
  return ctx.typertGateway.invoke({ peer: peer(ctx, principal), namespace: 'insights', method, args })
}

/** Record every access decision from now on, as action plus resources. */
function decisions(): () => { readonly action: string; readonly resources: readonly RemoteAccessResource[] }[] {
  const decide = vi.spyOn(RemoteAccessService.prototype, 'decide')
  return () => decide.mock.calls.map(([request]) => ({ action: request.action, resources: request.resources }))
}

const refused = (action: string, reason: string) => ({
  code: 'remote-access/denied',
  message: `remote access: ${action}: access denied (${reason})`,
  details: { action, reason },
})

describe('insights Gateway access', () => {
  it('dispatches the owner through the Gateway without an access decision', async () => {
    const { ctx, fake } = await harness()
    const decide = vi.spyOn(RemoteAccessService.prototype, 'decide')
    await expect(call(ctx, OWNER, 'getOverview')).resolves.toMatchObject({ fromDay: '2026-01-01' })
    await expect(call(ctx, OWNER, 'getDaySessions', { request: { day: '2026-01-07' } })).resolves.toMatchObject({ day: '2026-01-07' })
    await expect(call(ctx, OWNER, 'inspectContext', { sessionId: SESSION })).resolves.toMatchObject({ sessionId: SESSION })
    await expect(call(ctx, OWNER, 'getFleet', { sessionId: SESSION })).resolves.toMatchObject({ targetSessionId: SESSION })
    await expect(call(ctx, OWNER, 'listPricingCatalog')).resolves.toMatchObject([{ key: 'test:model' }])
    expect(decide).not.toHaveBeenCalled()
    expect(fake.getOverview).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(fake.getDaySessions).toHaveBeenCalledExactlyOnceWith({ day: '2026-01-07' })
    expect(fake.inspectContext).toHaveBeenCalledExactlyOnceWith(SESSION, undefined)
    expect(fake.getFleet).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(fake.listPricingCatalog).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('refuses a non-owner without bindings on every method before the provider runs', async () => {
    const { ctx, fake } = await harness()
    const calls: readonly [string, Readonly<Record<string, unknown>>][] = [
      ['getOverview', {}],
      ['getDaySessions', { request: { day: '2026-01-07' } }],
      ['inspectContext', { sessionId: SESSION }],
      ['getFleet', { sessionId: SESSION }],
      ['listPricingCatalog', {}],
    ]
    for (const [method, args] of calls) {
      await expect(call(ctx, GUEST, method, args)).rejects.toMatchObject(refused(`insights/${method}`, 'no-allow'))
    }
    for (const method of [fake.getOverview, fake.getDaySessions, fake.inspectContext, fake.getFleet, fake.listPricingCatalog]) {
      expect(method).not.toHaveBeenCalled()
    }
  })

  it('asks remoteAccess for the global resource on the global reads and the addressed Session on the Session reads', async () => {
    const { ctx } = await harness()
    const seen = decisions()
    await expect(call(ctx, GUEST, 'getOverview')).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(call(ctx, GUEST, 'getDaySessions', { request: { day: '2026-01-07' } })).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(call(ctx, GUEST, 'listPricingCatalog')).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(call(ctx, GUEST, 'inspectContext', { sessionId: PRIVATE })).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: PRIVATE })).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(seen()).toEqual([
      { action: 'insights/getOverview', resources: [GLOBAL] },
      { action: 'insights/getDaySessions', resources: [GLOBAL] },
      { action: 'insights/listPricingCatalog', resources: [GLOBAL] },
      { action: 'insights/inspectContext', resources: [{ kind: 'session', id: PRIVATE }] },
      { action: 'insights/getFleet', resources: [{ kind: 'session', id: PRIVATE }] },
    ])
  })

  it('lets a Session role read its Session while other Sessions and the global reads stay refused', async () => {
    const { ctx, fake, held } = await harness()
    held.push({ role: READER, resource: { kind: 'session', id: SESSION } })
    await expect(call(ctx, GUEST, 'inspectContext', { sessionId: SESSION })).resolves.toMatchObject({ sessionId: SESSION })
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: SESSION })).resolves.toMatchObject({ targetSessionId: SESSION })
    await expect(call(ctx, GUEST, 'inspectContext', { sessionId: PRIVATE })).rejects.toMatchObject(refused('insights/inspectContext', 'no-allow'))
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: PRIVATE })).rejects.toMatchObject(refused('insights/getFleet', 'no-allow'))
    await expect(call(ctx, GUEST, 'getOverview')).rejects.toMatchObject(refused('insights/getOverview', 'no-allow'))
    expect(fake.inspectContext).toHaveBeenCalledExactlyOnceWith(SESSION, undefined)
    expect(fake.getFleet).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(fake.getOverview).not.toHaveBeenCalled()
  })

  it('lets a global role run the three global reads while the Session reads stay refused', async () => {
    const { ctx, fake, held } = await harness()
    held.push({ role: LISTER, resource: GLOBAL })
    await expect(call(ctx, GUEST, 'getOverview')).resolves.toMatchObject({ fromDay: '2026-01-01' })
    await expect(call(ctx, GUEST, 'getDaySessions', { request: { day: '2026-01-07' } })).resolves.toMatchObject({ day: '2026-01-07' })
    await expect(call(ctx, GUEST, 'listPricingCatalog')).resolves.toMatchObject([{ key: 'test:model' }])
    await expect(call(ctx, GUEST, 'inspectContext', { sessionId: SESSION })).rejects.toMatchObject(refused('insights/inspectContext', 'no-allow'))
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: SESSION })).rejects.toMatchObject(refused('insights/getFleet', 'no-allow'))
    expect(fake.getOverview).toHaveBeenCalledOnce()
    expect(fake.getDaySessions).toHaveBeenCalledOnce()
    expect(fake.listPricingCatalog).toHaveBeenCalledOnce()
    expect(fake.inspectContext).not.toHaveBeenCalled()
    expect(fake.getFleet).not.toHaveBeenCalled()
  })

  it('refuses a malformed Session identity as resource-invalid without asking remoteAccess', async () => {
    const { ctx, fake, held } = await harness()
    held.push({ role: READER, resource: { kind: 'session', id: SESSION } })
    const seen = decisions()
    await expect(call(ctx, GUEST, 'inspectContext', { sessionId: 7 })).rejects.toMatchObject(refused('insights/inspectContext', 'resource-invalid'))
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: '' })).rejects.toMatchObject(refused('insights/getFleet', 'resource-invalid'))
    expect(seen()).toEqual([])
    expect(fake.inspectContext).not.toHaveBeenCalled()
    expect(fake.getFleet).not.toHaveBeenCalled()
  })

  it('redacts unauthorized ancestors, siblings, and descendants from getFleet for non-owner callers', async () => {
    const { ctx, fake, held } = await harness()
    const ALLOWED_CHILD = brandString<SessionId>('allowed-child')
    const PRIVATE_CHILD = brandString<SessionId>('private-child')
    const PRIVATE_SIBLING = brandString<SessionId>('private-sibling')
    const GRANDPARENT = brandString<SessionId>('allowed-grandparent')
    const node = (
      id: string,
      parentSessionId: string | null,
      title: string,
      cwd: string,
      input: number,
      cost: number | null,
      children: readonly unknown[] = [],
    ) => ({
      sessionId: id,
      parentSessionId,
      title,
      createdAt: 1,
      cwd,
      live: true,
      isTarget: id === SESSION,
      tokenUsage: { uncachedInputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cacheHitRate: 0,
      contextPressure: { pressureTokens: input, projectedTokens: null, contextWindow: 1000, occupancyPercent: input / 10 },
      stats: { turns: 1, steps: 1, llmMs: 10, toolMs: 0 },
      costSummary: {
        totalUsd: cost,
        unpricedRequests: cost === null ? 1 : 0,
        byModel: [{ provider: 'p', model: 'm', costUsd: cost, requests: 1, sourceKind: cost === null ? 'unpriced' : 'official-verified', freshness: cost === null ? 'unpriced' : 'fresh' }],
      },
      children,
    })
    const tree = {
      targetSessionId: SESSION,
      root: node(GRANDPARENT, null, 'Allowed GP', 'C:\\gp', 1000, 1.0, [
        node(PRIVATE, GRANDPARENT, 'Secret Root', 'C:\\secret', 5000, 5.0, [
          node(PRIVATE_SIBLING, PRIVATE, 'Secret Sibling', 'C:\\sibling', 2000, 2.0),
          node(SESSION, PRIVATE, 'Target Session', 'C:\\target', 100, 0.1, [
            node(PRIVATE_CHILD, SESSION, 'Secret Child', 'C:\\child', 3000, null),
            node(ALLOWED_CHILD, SESSION, 'Allowed Child', 'C:\\allowed', 200, 0.2),
          ]),
        ]),
      ]),
      rollup: {
        agentCount: 6,
        liveCount: 6,
        tokens: {
          uncachedInputTokens: 11300,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 7,
          totalPromptTokens: 11300,
          totalTokens: 11300,
          cacheHitRate: 0,
        },
        estimatedCostUsd: 8.3,
        unpricedRequests: 1,
        turns: 6,
        steps: 6,
      },
    }
    fake.getFleet.mockResolvedValue(tree as never)

    // Owner sees the full tree verbatim (including exact cacheWriteLongTokens).
    const ownerResult = await call(ctx, OWNER, 'getFleet', { sessionId: SESSION })
    expect(ownerResult).toBe(tree)

    // Guest allowed on SESSION, ALLOWED_CHILD, and GRANDPARENT (separated by unauthorized PRIVATE).
    held.push(
      { role: READER, resource: { kind: 'session', id: SESSION } },
      { role: READER, resource: { kind: 'session', id: ALLOWED_CHILD } },
      { role: READER, resource: { kind: 'session', id: GRANDPARENT } },
    )
    const guestResult = await call(ctx, GUEST, 'getFleet', { sessionId: SESSION }) as FleetLineageResult
    expect(guestResult.targetSessionId).toBe(SESSION)
    expect(guestResult.root.sessionId).toBe(SESSION)
    expect(guestResult.root.parentSessionId).toBeNull()
    expect(guestResult.root.children.map(child => child.sessionId)).toEqual([ALLOWED_CHILD])
    const serialized = JSON.stringify(guestResult)
    expect(serialized).not.toContain('Secret Root')
    expect(serialized).not.toContain('Secret Sibling')
    expect(serialized).not.toContain('Secret Child')
    expect(serialized).not.toContain('Allowed GP')
    expect(serialized).not.toContain('C:\\\\secret')
    expect(guestResult.rollup.agentCount).toBe(2)
    expect(guestResult.rollup.tokens.uncachedInputTokens).toBe(300)
    expect(guestResult.rollup.estimatedCostUsd).toBeCloseTo(0.3, 12)
    expect(guestResult.rollup.unpricedRequests).toBe(0)
    expect(guestResult.rollup.turns).toBe(2)
    expect(guestResult.rollup.steps).toBe(2)
  })

  it('keeps authorized ancestors when the ancestor chain is unbroken and prunes unauthorized sibling branches', async () => {
    const { ctx, fake, held } = await harness()
    const ALLOWED_PARENT = brandString<SessionId>('allowed-parent')
    const ALLOWED_SIBLING = brandString<SessionId>('allowed-sibling')
    const CLEAN_SIBLING = brandString<SessionId>('clean-sibling')
    const PRIVATE_SIBLING = brandString<SessionId>('private-sibling')
    const PRIVATE_SIBLING_CHILD = brandString<SessionId>('private-sibling-child')
    const ALLOWED_CHILD = brandString<SessionId>('allowed-child')
    const PRIVATE_GRANDCHILD = brandString<SessionId>('private-grandchild')
    const node = (id: string, parentSessionId: string | null, input: number, cost: number | null, children: readonly unknown[] = []) => ({
      sessionId: id,
      parentSessionId,
      title: id,
      createdAt: 1,
      cwd: null,
      live: false,
      isTarget: id === SESSION,
      tokenUsage: { uncachedInputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cacheHitRate: 0,
      contextPressure: { pressureTokens: input, projectedTokens: null, contextWindow: 1000, occupancyPercent: input / 10 },
      stats: { turns: 1, steps: 1, llmMs: 10, toolMs: 0 },
      costSummary: {
        totalUsd: cost,
        unpricedRequests: cost === null ? 1 : 0,
        byModel: [{ provider: 'p', model: 'm', costUsd: cost, requests: 1, sourceKind: cost === null ? 'unpriced' : 'official-verified', freshness: cost === null ? 'unpriced' : 'fresh' }],
      },
      children,
    })
    fake.getFleet.mockResolvedValue({
      targetSessionId: SESSION,
      root: node(ALLOWED_PARENT, null, 0, null, [
        node(PRIVATE_SIBLING, ALLOWED_PARENT, 900, 9),
        node(CLEAN_SIBLING, ALLOWED_PARENT, 0, null),
        node(ALLOWED_SIBLING, ALLOWED_PARENT, 0, null, [node(PRIVATE_SIBLING_CHILD, ALLOWED_SIBLING, 900, 9)]),
        node(SESSION, ALLOWED_PARENT, 0, null, [
          node(ALLOWED_CHILD, SESSION, 0, null, [node(PRIVATE_GRANDCHILD, ALLOWED_CHILD, 500, 5)]),
        ]),
      ]),
      rollup: {
        agentCount: 7, liveCount: 0,
        tokens: {
          uncachedInputTokens: 2300,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 2300,
          totalTokens: 2300,
          cacheHitRate: 0,
        },
        estimatedCostUsd: 14, unpricedRequests: 5, turns: 7, steps: 7,
      },
    } as never)
    held.push(
      { role: READER, resource: { kind: 'session', id: SESSION } },
      { role: READER, resource: { kind: 'session', id: ALLOWED_PARENT } },
      { role: READER, resource: { kind: 'session', id: CLEAN_SIBLING } },
      { role: READER, resource: { kind: 'session', id: ALLOWED_SIBLING } },
      { role: READER, resource: { kind: 'session', id: ALLOWED_CHILD } },
    )
    const result = await call(ctx, GUEST, 'getFleet', { sessionId: SESSION }) as { root: { sessionId: string; children: Array<{ sessionId: string; children: unknown[] }> }; rollup: { agentCount: number; tokens: { uncachedInputTokens: number; cacheHitRate: number | null }; estimatedCostUsd: number | null } }
    expect(result.root.sessionId).toBe(ALLOWED_PARENT)
    expect(result.root.children.map(child => child.sessionId)).toEqual([CLEAN_SIBLING, ALLOWED_SIBLING, SESSION])
    expect(result.root.children[1]?.children).toEqual([])
    expect(result.rollup.agentCount).toBe(5)
    expect(result.rollup.tokens.uncachedInputTokens).toBe(0)
    expect(result.rollup.tokens.cacheHitRate).toBeNull()
    expect(result.rollup.estimatedCostUsd).toBeNull()

    // Defensive check: when target itself is denied inside scopeFleetByAccess, reject with remote-access/denied.
    fake.getFleet.mockResolvedValueOnce({
      targetSessionId: PRIVATE,
      root: node(PRIVATE, null, 1, null),
      rollup: {
        agentCount: 1, liveCount: 0,
        tokens: {
          uncachedInputTokens: 1,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 1,
          totalTokens: 1,
          cacheHitRate: 0,
        },
        estimatedCostUsd: null, unpricedRequests: 1, turns: 1, steps: 1,
      },
    } as never)
    await expect(call(ctx, GUEST, 'getFleet', { sessionId: SESSION })).rejects.toMatchObject(refused('insights/getFleet', 'no-allow'))
  })

  it('fails closed to the addressed session when remoteAccess is absent for a non-owner call', async () => {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(InsightsController)
    const fake = fakeInsights()
    ctx.provide('sessionInsights', fake)
    const OTHER = brandString<SessionId>('other-node')
    fake.getFleet.mockResolvedValue({
      targetSessionId: SESSION,
      root: {
        sessionId: OTHER, parentSessionId: null, title: 'Secret', createdAt: 1, cwd: null, live: false, isTarget: false,
        tokenUsage: { uncachedInputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cacheHitRate: 0,
        contextPressure: { pressureTokens: 500, projectedTokens: null, contextWindow: 1000, occupancyPercent: 50 },
        stats: { turns: 1, steps: 1, llmMs: 10, toolMs: 0 },
        costSummary: { totalUsd: null, unpricedRequests: 1, byModel: [] },
        children: [{
          sessionId: SESSION, parentSessionId: OTHER, title: 'Target', createdAt: 2, cwd: null, live: false, isTarget: true,
          tokenUsage: { uncachedInputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          cacheHitRate: 0,
          contextPressure: { pressureTokens: 10, projectedTokens: null, contextWindow: 1000, occupancyPercent: 1 },
          stats: { turns: 1, steps: 1, llmMs: 10, toolMs: 0 },
          costSummary: { totalUsd: null, unpricedRequests: 1, byModel: [] },
          children: [],
        }],
      },
      rollup: {
        agentCount: 2, liveCount: 0,
        tokens: {
          uncachedInputTokens: 510,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 510,
          totalTokens: 510,
          cacheHitRate: 0,
        },
        estimatedCostUsd: null, unpricedRequests: 2, turns: 2, steps: 2,
      },
    } as never)
    const scoped = ctx.extend({ invocation: { peer: peer(ctx, GUEST), request: { namespace: 'insights', method: 'getFleet', args: { sessionId: SESSION } } } as never }).get('insightsController')!
    const result = await scoped.getFleet(SESSION)
    expect(result.root.sessionId).toBe(SESSION)
    expect(result.root.parentSessionId).toBeNull()
    expect(result.rollup.agentCount).toBe(1)
    expect(result.rollup.tokens.uncachedInputTokens).toBe(10)
  })
})
