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
})
