/** Direct endpoint behavior of the `insights` namespace over a fake provider. */

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { InsightsError, type InsightsErrorCode } from '@deepseek-ai/dsh-session-insights'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { remoteErrorOf, remoteMethods, type RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import InsightsController from '../src/index.ts'
import { fakeInsights, type InsightsProvider } from './fake-insights.ts'
import { DAYS, FLEET, INSPECTION, OVERVIEW, PRICING, SESSION } from './fixtures.ts'

const roots: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** Boot the controller alone, then provide the fake under the service key once it is active. */
async function boot(fake?: InsightsProvider): Promise<{ readonly ctx: Context; readonly controller: InsightsController }> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(InsightsController)
  if (fake !== undefined) ctx.provide('sessionInsights', fake)
  return { ctx, controller: ctx.insightsController }
}

/** Run one call and return its typed Remote failure; a success or an untyped throw fails the spec. */
async function failureOf(call: () => unknown): Promise<RemoteFailure> {
  try {
    await call()
  } catch (error: unknown) {
    const failure = remoteErrorOf(error)
    if (failure === undefined) throw new Error(`expected a RemoteError, received ${String(error)}`)
    return failure
  }
  throw new Error('expected the call to fail')
}

describe('insights Remote registration', () => {
  it('registers the namespace and its five methods while no provider is active', async () => {
    const { controller } = await boot()
    expect(controller.typertRemote.namespace).toBe('insights')
    expect(remoteMethods(controller).map(method => method.method)).toEqual([
      'getOverview', 'getDaySessions', 'inspectContext', 'getFleet', 'listPricingCatalog',
    ])
  })

  it('declares the session resource reader on the two session-addressed reads only', async () => {
    const { controller } = await boot()
    const declared = remoteMethods(controller).map(method => [method.method, Object.keys(method.resources ?? {})])
    expect(declared).toEqual([
      ['getOverview', []],
      ['getDaySessions', []],
      ['inspectContext', ['session']],
      ['getFleet', ['session']],
      ['listPricingCatalog', []],
    ])
    const inspect = remoteMethods(controller).find(method => method.method === 'inspectContext')!.resources!
    const fleet = remoteMethods(controller).find(method => method.method === 'getFleet')!.resources!
    expect(inspect.session!(SESSION, undefined, undefined)).toBe(SESSION)
    expect(fleet.session!(SESSION, undefined)).toBe(SESSION)
  })

  it('answers insights/unavailable from every method and names the missing composition', async () => {
    const { controller } = await boot()
    const calls: readonly (() => unknown)[] = [
      () => controller.getOverview(),
      () => controller.getDaySessions({ day: '2026-01-07' }),
      () => controller.inspectContext(SESSION),
      () => controller.getFleet(SESSION),
      () => controller.listPricingCatalog(),
    ]
    for (const call of calls) {
      await expect(failureOf(call)).resolves.toMatchObject({
        code: 'insights/unavailable',
        message: 'session insights service is absent: mount @deepseek-ai/dsh-session-insights beside @deepseek-ai/dsh-session, @deepseek-ai/dsh-session-projection, and @deepseek-ai/dsh-session-query in the profile composition',
      })
    }
  })
})

describe('insights wire validation', () => {
  it('rejects malformed requests with insights/invalid-request before the provider runs', async () => {
    const fake = fakeInsights()
    const { controller } = await boot(fake)
    const blank = brandString<SessionId>('')
    const rates = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
    const cases: readonly [string, () => unknown][] = [
      ['getOverview', () => controller.getOverview({ range: { fromDay: 'yesterday', toDay: '2026-01-07' } })],
      ['getOverview', () => controller.getOverview({ range: '7d', nowMs: -1 })],
      ['getOverview', () => controller.getOverview({ range: '7d', nowMs: 1.5 })],
      ['getDaySessions', () => controller.getDaySessions({ day: '2026-1-7' })],
      ['inspectContext', () => controller.inspectContext(SESSION, { topItemsLimit: 1.5 })],
      ['inspectContext', () => controller.inspectContext(blank)],
      ['getFleet', () => controller.getFleet(blank)],
      ['listPricingCatalog', () => controller.listPricingCatalog({ overrides: [{ key: '', rates }] })],
      ['listPricingCatalog', () => controller.listPricingCatalog({ overrides: [{ key: 'a:b', rates: { ...rates, input: -1 } }] })],
      ['listPricingCatalog', () => controller.listPricingCatalog({ includeCatalogFallback: 'yes' } as never)],
    ]
    for (const [method, call] of cases) {
      const fail = await failureOf(call)
      expect(fail).toMatchObject({
        code: 'insights/invalid-request',
        message: `invalid payload for insights.${method}`,
      })
      const details = fail.details as { readonly issues?: readonly object[] }
      expect(Array.isArray(details.issues)).toBe(true)
    }
    for (const method of [fake.getOverview, fake.getDaySessions, fake.inspectContext, fake.getFleet, fake.listPricingCatalog]) {
      expect(method).not.toHaveBeenCalled()
    }
  })

  it('passes every validated request to the provider unchanged', async () => {
    const fake = fakeInsights()
    const { controller } = await boot(fake)
    const overviewRequest = { range: { fromDay: '2026-01-01', toDay: '2026-01-07' }, cwd: null, provider: 'p', model: 'm', nowMs: 0 }
    const dayRequest = { day: '2026-01-07', nowMs: 1 }
    const override = {
      key: 'test:model',
      rates: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 2 },
      offPeakRates: { input: 0.5, output: 0.5, cacheRead: 0, cacheWrite: 0 },
      knownFree: true,
      note: 'negotiated',
      updatedAt: '2026-01-01',
    }
    const catalogOptions = { overrides: [override], includeCatalogFallback: true }

    expect(await controller.getOverview()).toBe(OVERVIEW)
    expect(await controller.getOverview(overviewRequest)).toBe(OVERVIEW)
    expect(await controller.getDaySessions(dayRequest)).toBe(DAYS)
    expect(await controller.inspectContext(SESSION)).toBe(INSPECTION)
    expect(await controller.inspectContext(SESSION, { topItemsLimit: 0 })).toBe(INSPECTION)
    expect(await controller.getFleet(SESSION)).toBe(FLEET)
    expect(controller.listPricingCatalog()).toBe(PRICING)
    expect(controller.listPricingCatalog(catalogOptions)).toBe(PRICING)

    expect(fake.getOverview.mock.calls).toEqual([[undefined], [overviewRequest]])
    expect(fake.getDaySessions).toHaveBeenCalledExactlyOnceWith(dayRequest)
    expect(fake.inspectContext.mock.calls).toEqual([[SESSION, undefined], [SESSION, { topItemsLimit: 0 }]])
    expect(fake.getFleet).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(fake.listPricingCatalog.mock.calls).toEqual([[undefined], [catalogOptions]])
  })
})

describe('insights failure mapping', () => {
  const mapped: readonly [InsightsErrorCode, string, string][] = [
    ['INSIGHTS_SQLITE_DISABLED', 'insights/sqlite-disabled', 'provider refused'],
    ['INSIGHTS_INVALID_REQUEST', 'insights/invalid-request', 'provider refused'],
    ['INSIGHTS_DATABASE_FAILED', 'insights/database-failed', 'insights derived index failed'],
  ]

  it.each(mapped)('maps %s to %s with the wire message and cause', async (code, remoteCode, expectedMessage) => {
    const fake = fakeInsights()
    const cause = new InsightsError('provider refused', code)
    fake.getOverview.mockRejectedValue(cause)
    const { controller } = await boot(fake)
    const failure = await failureOf(() => controller.getOverview())
    expect(failure).toMatchObject({ code: remoteCode, message: expectedMessage, details: {} })
    expect(failure.cause).toBe(cause)
  })

  it('sanitizes host filesystem paths out of insights/database-failed wire errors', async () => {
    const fake = fakeInsights()
    const cause = new InsightsError(
      'session-insights: opening the derived index at "C:\\secret\\user\\insights.sqlite" failed: EACCES',
      'INSIGHTS_DATABASE_FAILED',
    )
    fake.getOverview.mockRejectedValue(cause)
    const { controller } = await boot(fake)
    const failure = await failureOf(() => controller.getOverview())
    expect(failure.code).toBe('insights/database-failed')
    expect(failure.message).toBe('insights derived index failed')
    expect(failure.message).not.toContain('secret')
    expect(failure.message).not.toContain('insights.sqlite')
    expect(failure.cause).toBe(cause)
  })

  it('maps a duplicate contributor registration, which no read can address, to gateway/internal', async () => {
    const fake = fakeInsights()
    const cause = new InsightsError('contributor "x" is registered twice', 'INSIGHTS_DUPLICATE_CONTRIBUTOR')
    fake.getOverview.mockRejectedValue(cause)
    const { controller } = await boot(fake)
    const failure = await failureOf(() => controller.getOverview())
    expect(failure).toMatchObject({ code: 'gateway/internal', message: 'insights.getOverview failed: contributor "x" is registered twice' })
    expect(failure.cause).toBe(cause)
  })

  it('maps session-not-found with the session id on session reads and to gateway/internal on a global read', async () => {
    const fake = fakeInsights()
    const cause = new InsightsError('session "session-a" is not in the logical corpus', 'INSIGHTS_SESSION_NOT_FOUND')
    fake.inspectContext.mockRejectedValue(cause)
    fake.getFleet.mockRejectedValue(cause)
    fake.getOverview.mockRejectedValue(cause)
    const { controller } = await boot(fake)
    await expect(failureOf(() => controller.inspectContext(SESSION))).resolves.toMatchObject({
      code: 'insights/session-not-found', message: cause.message, details: { sessionId: SESSION }, cause,
    })
    await expect(failureOf(() => controller.getFleet(SESSION))).resolves.toMatchObject({
      code: 'insights/session-not-found', details: { sessionId: SESSION },
    })
    await expect(failureOf(() => controller.getOverview())).resolves.toMatchObject({
      code: 'gateway/internal', message: `insights.getOverview failed: ${cause.message}`,
    })
  })

  it('maps foreign failures to gateway/internal with their message and the original as cause', async () => {
    const fake = fakeInsights()
    const error = new Error('sqlite exploded')
    fake.getDaySessions.mockRejectedValueOnce(error).mockRejectedValueOnce('bare text')
    const { controller } = await boot(fake)
    await expect(failureOf(() => controller.getDaySessions({ day: '2026-01-07' }))).resolves.toMatchObject({
      code: 'gateway/internal', message: 'insights.getDaySessions failed: sqlite exploded', cause: error,
    })
    await expect(failureOf(() => controller.getDaySessions({ day: '2026-01-07' }))).resolves.toMatchObject({
      code: 'gateway/internal', message: 'insights.getDaySessions failed: bare text',
    })
  })
})

describe('insights cancellation', () => {
  it('answers gateway/cancelled without reaching the provider when the signal is already aborted', async () => {
    const fake = fakeInsights()
    const { controller } = await boot(fake)
    const signal = AbortSignal.abort()
    const calls: readonly (() => unknown)[] = [
      () => controller.getOverview(undefined, signal),
      () => controller.getDaySessions({ day: '2026-01-07' }, signal),
      () => controller.inspectContext(SESSION, undefined, signal),
      () => controller.getFleet(SESSION, signal),
    ]
    for (const call of calls) {
      await expect(failureOf(call)).resolves.toMatchObject({ code: 'gateway/cancelled' })
    }
    expect(fake.getOverview).not.toHaveBeenCalled()
    expect(fake.getDaySessions).not.toHaveBeenCalled()
    expect(fake.inspectContext).not.toHaveBeenCalled()
    expect(fake.getFleet).not.toHaveBeenCalled()
  })

  it('answers gateway/cancelled when the signal aborts while the provider runs', async () => {
    const fake = fakeInsights()
    const abort = new AbortController()
    fake.getOverview.mockImplementation(async () => {
      abort.abort()
      return OVERVIEW
    })
    const { controller } = await boot(fake)
    await expect(failureOf(() => controller.getOverview(undefined, abort.signal))).resolves.toMatchObject({
      code: 'gateway/cancelled', message: 'insights.getOverview was aborted',
    })
    expect(fake.getOverview).toHaveBeenCalledOnce()
  })
})
