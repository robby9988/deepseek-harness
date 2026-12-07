import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

const transports = [
  { transport: 'stdio' as const, serverName: 'fixture', command: 'fixture-server' },
  { transport: 'streamable-http' as const, serverName: 'fixture', url: 'https://example.invalid/mcp' },
]

describe.each(transports)('tool discovery configuration for $transport', (transport) => {
  it('retains eager defaults and resolves bounded search budgets', () => {
    expect(Config(transport)).toMatchObject({ connectionMode: 'eager', toolLoading: 'eager', toolSearchPageSize: 20, toolSearchMaxBytes: 16_384 })
    expect(Config({ ...transport, toolLoading: 'search' })).toMatchObject({ toolLoading: 'search', toolSearchPageSize: 20, toolSearchMaxBytes: 16_384 })
    expect(Config({ ...transport, toolLoading: 'on-demand' }).toolLoading).toBe('on-demand')
    expect(Config({ ...transport, connectionMode: 'on-demand' }).connectionMode).toBe('on-demand')
    expect(Config({ ...transport, toolLoading: 'search', toolSearchPageSize: 1, toolSearchMaxBytes: 256 }))
      .toMatchObject({ toolSearchPageSize: 1, toolSearchMaxBytes: 256 })
    expect(Config({ ...transport, toolSearchPageSize: 100, toolSearchMaxBytes: 1_048_576 }))
      .toMatchObject({ toolSearchPageSize: 100, toolSearchMaxBytes: 1_048_576 })
  })

  it.each([
    { toolSearchPageSize: 0 }, { toolSearchPageSize: 101 }, { toolSearchPageSize: 1.5 },
    { toolSearchMaxBytes: 255 }, { toolSearchMaxBytes: 1_048_577 }, { toolSearchMaxBytes: 256.5 },
  ])('rejects an invalid discovery budget %j', (budget) => {
    expect(() => Config({ ...transport, ...budget })).toThrow()
  })

  it('disables reconnect metadata reuse by default and accepts explicit bounded reuse', () => {
    expect(Config(transport)).toMatchObject({ toolMetadataCacheTtlMs: 0, toolMetadataCacheMaxBytes: 1_048_576 })
    expect(Config({ ...transport, toolMetadataCacheTtlMs: 30_000, toolMetadataCacheMaxBytes: 256 }))
      .toMatchObject({ toolMetadataCacheTtlMs: 30_000, toolMetadataCacheMaxBytes: 256 })
  })

  it.each([
    { toolMetadataCacheTtlMs: -1 }, { toolMetadataCacheTtlMs: 0.5 }, { toolMetadataCacheTtlMs: 2_147_483_648 },
    { toolMetadataCacheMaxBytes: 0 }, { toolMetadataCacheMaxBytes: 1.5 }, { toolMetadataCacheMaxBytes: Infinity },
  ])('rejects an invalid metadata cache budget %j', (budget) => {
    expect(() => Config({ ...transport, ...budget })).toThrow()
  })
})
