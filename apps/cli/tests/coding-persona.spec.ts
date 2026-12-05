/** Shipped persona text, profile parity, and retained system-prompt defaults from source YAML. */
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt, type Config as SystemPromptConfig } from '@deepseek-ai/dsh-system-prompt'
import { expect, it } from 'vitest'
import { CODING_IDENTITY, CODING_PERSONA } from './fixtures/coding-persona.ts'

const bundles = new URL('../../../packages/bundle/', import.meta.url)
const patch = (file: string) => loadOverlayPatches('coding persona', fileURLToPath(new URL(file, bundles)))

function profilePrompt(profile: 'headless' | 'sdk-app'): SystemPromptConfig {
  const rows = composeEntries([patch('base/cordis.patch.yml'), patch(`${profile}/cordis.patch.yml`)])
  return rows.find(row => row.id === 'system-prompt')!.config as SystemPromptConfig
}

function preset(id: 'standard' | 'cordis' | 'ptc'): PresetDefinition {
  return composeEntries([patch(`web-app/presets/${id}.patch.yml`)])[0]!.config as PresetDefinition
}

it('ships the same five working principles in standard, headless, and SDK personas', () => {
  const config = { prefix: `${CODING_PERSONA}\n` }
  expect(preset('standard').plugins.find(row => row.id === 'persona')?.config).toEqual(config)
  for (const profile of ['headless', 'sdk-app'] as const) {
    expect(profilePrompt(profile)).toEqual({ personaPrefix: config.prefix })
  }
  expect(preset('standard').plugins.find(row => row.id === 'agent-instructions')?.config).toEqual({ maxBytes: 65536 })
  expect(preset('standard').plugins.find(row => row.id === 'time-context')).toEqual({
    id: 'time-context', name: '@deepseek-ai/dsh-time-context',
  })
})

it.each(['headless', 'sdk-app'] as const)('retains the harness identity and runtime context in %s', async (profile) => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, profilePrompt(profile))
    ctx.systemPrompt.variable('model', () => 'fixture-model')
    ctx.systemPrompt.context({ name: 'fixture:context', order: 0, text: 'Current runtime context.' })
    const assembly = await ctx.systemPrompt.assemble()
    expect(renderPrompt(assembly)).toBe(`You are an AI agent powered by DeepSeek Harness.\n\n${CODING_PERSONA.replace('{{model}}', 'fixture-model')}`)
    expect(assembly.contexts).toEqual([{ name: 'fixture:context', text: 'Current runtime context.' }])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps the PTC and Creator personas scoped to their existing roles', () => {
  expect(preset('ptc').plugins.find(row => row.id === 'persona')?.config).toEqual({ prefix: CODING_IDENTITY })
  expect(preset('cordis').plugins.find(row => row.id === 'persona')?.config).toEqual({
    prefix: `${CODING_IDENTITY} You help the user customize DeepSeek Harness itself.`,
  })
})
