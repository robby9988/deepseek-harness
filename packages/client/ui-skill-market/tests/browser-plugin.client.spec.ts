// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply, inject, type SkillMarketFace } from '../src/client/index.ts'

it('contributes Skills to the Plugins page, follows Host invalidations, and withdraws on dispose', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('locale', new LocaleRuntime(ctx))
  const skillMarket = {
    listSources: vi.fn(() => Promise.resolve({ ok: true as const, value: [] })),
    search: vi.fn(),
    inspect: vi.fn(),
    installSkill: vi.fn(),
    setSources: vi.fn(),
  }
  const skillManager = {
    list: vi.fn(() => Promise.resolve({ ok: true as const, value: [] })),
    listInventory: vi.fn(() => Promise.resolve({ ok: true as const, value: { managed: [], external: [] } })),
    getGovernance: vi.fn(() => Promise.resolve({
      ok: true as const,
      value: {
        generatedAt: 1,
        staleAfterDays: 30,
        budget: {
          activeModelSkillCount: 0,
          totalInstalledCount: 0,
          totalCatalogChars: 0,
          estimatedTokens: 0,
          budgetTokens: 2000,
          ratio: 0,
          status: 'healthy' as const,
        },
        usage: {},
        overlaps: [],
        recommendations: [],
      },
    })),
    installSkill: vi.fn(),
    previewDiff: vi.fn(),
    previewFile: vi.fn(),
    auditInstalled: vi.fn(),
    auditExternal: vi.fn(),
    rollback: vi.fn(),
    setPolicy: vi.fn(),
    setExternalPolicy: vi.fn(),
    uninstall: vi.fn(),
  }
  const remote = new TestRemote(ctx, { skillMarket, skillManager })
  const slots = ctx.get('slots') as SlotRegistry
  slots.register({ name: 'root', children: { 'plugins.tab': { kind: 'list', scope: 'root' } } } as never, () => null)

  const fiber = await ctx.plugin({ inject: [...inject], apply }).await()
  const [entry] = slots.entries('plugins.tab')
  expect(entry?.options.id).toBe('skills')
  expect(resolveSlotLabel(entry?.options.label)).toBe('Skills')

  // Idle tab ignores background invalidations until opened.
  remote.emit('skill-market/changed', [])
  remote.emit('skill-manager/changed', [])
  ctx.emit('connection/reset')
  expect(skillMarket.listSources).not.toHaveBeenCalled()
  expect(skillManager.listInventory).not.toHaveBeenCalled()

  const injected: object = entry!.inject!()
  const face = injected as SkillMarketFace
  face.ensure()
  await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
  expect(skillMarket.listSources).toHaveBeenCalledTimes(1)
  expect(skillManager.listInventory).toHaveBeenCalledTimes(1)

  remote.emit('skill-market/changed', [])
  remote.emit('skill-manager/changed', [])
  ctx.emit('connection/reset')
  await vi.waitFor(() => {
    expect(skillMarket.listSources).toHaveBeenCalledTimes(3)
    expect(skillManager.listInventory).toHaveBeenCalledTimes(3)
  })

  await fiber.dispose()
  expect(slots.entries('plugins.tab')).toEqual([])
})
