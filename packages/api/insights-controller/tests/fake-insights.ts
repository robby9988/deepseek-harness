/** A fake `ctx.sessionInsights` provider: every method is a spy returning an empty typed result. */

import type { SessionInsightsService } from '@deepseek-ai/dsh-session-insights'
import { vi, type Mock } from 'vitest'
import { DAYS, FLEET, INSPECTION, OVERVIEW, PRICING } from './fixtures.ts'

export type InsightsProvider = Pick<
  SessionInsightsService,
  'getOverview' | 'getDaySessions' | 'inspectContext' | 'getFleet' | 'listPricingCatalog'
>

export type FakeInsights = { [K in keyof InsightsProvider]: Mock<InsightsProvider[K]> }

/** Build the fake; the Loader-free specs provide it under `ctx.provide('sessionInsights', ...)`. */
export function fakeInsights(): FakeInsights {
  return {
    getOverview: vi.fn<SessionInsightsService['getOverview']>(async () => OVERVIEW),
    getDaySessions: vi.fn<SessionInsightsService['getDaySessions']>(async () => DAYS),
    inspectContext: vi.fn<SessionInsightsService['inspectContext']>(async () => INSPECTION),
    getFleet: vi.fn<SessionInsightsService['getFleet']>(async () => FLEET),
    listPricingCatalog: vi.fn<SessionInsightsService['listPricingCatalog']>(() => PRICING),
  }
}
