/** The service Config: its defaults, its volatile pricing fields, and overrides that keep an absent off-peak price absent. */

import { describe, expect, it } from 'vitest'
import SessionInsightsService, { DEFAULT_STALE_AFTER_DAYS } from '@deepseek-ai/dsh-session-insights'

describe('SessionInsightsService.Config', () => {
  it('defaults the derived index to startup WAL and the pricing fields to fresh and unpriced', () => {
    const config = SessionInsightsService.Config({ path: ':memory:' })
    expect(config.path).toBe(':memory:')
    expect(config.openAt).toBe('startup')
    expect(config.journalMode).toBe('wal')
    expect(config.staleAfterDays.get()).toBe(DEFAULT_STALE_AFTER_DAYS)
    expect(config.pricingOverrides.get()).toEqual([])
  })

  it('keeps an override without an off-peak price absent, so no peak schedule is implied', () => {
    const rates = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
    const offPeakRates = { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 }
    const without = SessionInsightsService.Config({ path: ':memory:', pricingOverrides: [{ key: 'a:b', rates }] })
    expect(without.pricingOverrides.get()).toEqual([{ key: 'a:b', rates }])
    const priced = SessionInsightsService.Config({ path: ':memory:', pricingOverrides: [{ key: 'a:b', rates, offPeakRates, knownFree: false, note: 'n', updatedAt: '2026-01-07' }] })
    expect(priced.pricingOverrides.get()).toEqual([{ key: 'a:b', rates, offPeakRates, knownFree: false, note: 'n', updatedAt: '2026-01-07' }])
  })
})
