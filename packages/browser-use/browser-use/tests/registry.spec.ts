import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import BrowserUseRegistry from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { BrowserUseProviderName } from '../src/types.ts'

const MCP = brandString<BrowserUseProviderName>('playwright-mcp')
const ALTERNATE = brandString<BrowserUseProviderName>('test-provider')

describe('browser-use provider registration', () => {
  it('rejects a second provider and permits registration after disposal', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(BrowserUseRegistry)
      expect(ctx.browserUse.providerName).toBeUndefined()
      const dispose = ctx.browserUse.register(MCP)
      expect(ctx.browserUse.providerName).toBe(MCP)
      expect(() => ctx.browserUse.register(MCP)).toThrow('already registered')
      expect(() => ctx.browserUse.register(ALTERNATE)).toThrow('playwright-mcp')
      await dispose()
      expect(ctx.browserUse.providerName).toBeUndefined()
      const disposeAlternate = ctx.browserUse.register(ALTERNATE)
      await dispose()
      expect(ctx.browserUse.providerName).toBe(ALTERNATE)
      await disposeAlternate()
      expect(ctx.browserUse.providerName).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('releases a provider contribution when its plugin unloads', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(BrowserUseRegistry)
      const provider = ctx.plugin({
        name: 'test-browser-use-provider',
        inject: ['browserUse'],
        apply(ctx: Context) { ctx.browserUse.register(MCP) },
      })
      await provider
      expect(ctx.browserUse.providerName).toBe(MCP)
      await provider.dispose()
      expect(ctx.browserUse.providerName).toBeUndefined()
      ctx.browserUse.register(ALTERNATE)
      expect(ctx.browserUse.providerName).toBe(ALTERNATE)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
