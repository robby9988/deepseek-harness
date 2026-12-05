/** Upgrade compatibility for saved configuration after built-in feature removal. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { expect, it, onTestFinished } from 'vitest'
import { boot, composeEntries, readProfilePatches, type ProfileContext } from '../src/index.ts'
import { retireProfileEntries, retireProfilePatches } from '../src/retired-features.ts'

it('removes old recommendation overrides and explicit CUA/Stagehand insertions without mutating inputs', () => {
  const patches: PatchOptions[] = [
    { insert: [{ id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop', config: { model: 'existing' } }] },
    { id: 'action-cards', config: { enabled: true } },
    { id: 'creation-recommendations', config: { enabled: true } },
    { id: 'plugin-recommendations', disabled: false },
    { insert: [
      { id: 'custom-cua', name: '@deepseek-ai/dsh-cua-macos' },
      { id: 'custom-stagehand', name: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native' },
      { id: 'retained-acp-client', name: '@deepseek-ai/dsh-subagent-acp' },
    ] },
    { id: 'custom-cua', config: { agentPreset: 'ptc' } },
    { id: 'agent-loop', config: { model: 'configured' } },
  ]
  const before = structuredClone(patches)
  const warnings: string[] = []
  expect(composeEntries([patches], warning => warnings.push(warning))).toEqual([
    { id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop', config: { model: 'configured' } },
    { id: 'retained-acp-client', name: '@deepseek-ai/dsh-subagent-acp' },
  ])
  expect(warnings).toEqual([])
  expect(patches).toEqual(before)
})

it('preserves custom replacements and diagnostics for unrelated missing rows and packages', () => {
  const patches: PatchOptions[] = [
    { insert: [
      { id: 'action-cards', name: '@acme/local-cards' },
      { id: 'unknown', name: '@acme/missing-plugin' },
      { id: 'similar', name: '@deepseek-ai/dsh-cua-custom' },
    ] },
    { id: 'action-cards', config: { enabled: true } },
    { id: 'unrelated-missing', config: { enabled: true } },
    { id: 'unrelated-empty', insert: [] },
  ]
  const warnings: string[] = []
  expect(composeEntries([patches], warning => warnings.push(warning))).toEqual([
    { id: 'action-cards', name: '@acme/local-cards', config: { enabled: true } },
    { id: 'unknown', name: '@acme/missing-plugin' },
    { id: 'similar', name: '@deepseek-ai/dsh-cua-custom' },
  ])
  expect(warnings).toEqual([
    'patch: entry "unrelated-missing" not found',
    'patch insert: entry "unrelated-empty" not found',
  ])
})

it('filters nested groups and preset plugin lists while preserving other configuration data', () => {
  const data = [{ name: '@deepseek-ai/dsh-cua', note: 'ordinary configuration data' }]
  expect(retireProfileEntries([
    { id: 'group', name: 'cordis:group', group: true, config: [
      { id: 'analytics', name: '@deepseek-ai/dsh-client-product-analytics/client' },
      { id: 'theme', name: '@acme/theme', config: data },
    ] },
    { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: {
      plugins: [
        { id: 'old-computer', name: '@deepseek-ai/dsh-computer-use' },
        { id: 'shell', name: '@acme/shell' },
      ],
    } },
  ])).toEqual([
    { id: 'group', name: 'cordis:group', group: true, config: [
      { id: 'theme', name: '@acme/theme', config: data },
    ] },
    { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: {
      plugins: [{ id: 'shell', name: '@acme/shell' }],
    } },
  ])
  expect(retireProfilePatches([
    { insert: [{ id: 'group', name: 'cordis:group', group: true, config: [] }] },
    { id: 'group', config: [
      { id: 'old-card', name: '@deepseek-ai/dsh-action-cards' },
      { id: 'kept', name: '@acme/kept' },
    ] },
    { id: 'old-card', config: { enabled: true } },
  ])).toEqual([
    { insert: [{ id: 'group', name: 'cordis:group', group: true, config: [] }] },
    { id: 'group', config: [{ id: 'kept', name: '@acme/kept' }] },
  ])
})

it.each([
  '@acme/theme',
  '@deepseek-ai/dsh-agent-preset-registry',
  '@deepseek-ai/dsh-agent-preset-custom',
  '@deepseek-ai/dsh-agent-preset/client',
])('preserves ordinary config.plugins data owned by %s', (name) => {
  const config = { plugins: [{ name: '@deepseek-ai/dsh-cua', note: 'ordinary configuration data' }] }
  const entries = [{ id: 'extension', name, config }]
  const patches: PatchOptions[] = [
    { insert: entries },
    { id: 'extension', config },
    { id: 'extension', name, config },
  ]
  expect(retireProfileEntries(entries)).toEqual(entries)
  expect(retireProfilePatches(patches)).toEqual(patches)
})

it('filters retired plugins in an official preset and its config-only overlay across layers', () => {
  const base: PatchOptions[] = [{ insert: [{ id: 'group', name: 'cordis:group', group: true, config: [] }] }]
  const declaration: PatchOptions[] = [{ id: 'group', config: [{
    id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: {
      id: 'ptc', plugins: [
        { id: 'old-computer', name: '@deepseek-ai/dsh-computer-use' },
        { id: 'shell', name: '@acme/shell' },
      ],
    },
  }] }]
  const overlay: PatchOptions[] = [{ id: 'preset', config: {
    id: 'ptc', plugins: [
      { id: 'old-stagehand', name: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native' },
      { id: 'browser', name: '@acme/browser' },
    ],
  } }]
  const warnings: string[] = []
  expect(composeEntries([base, declaration, overlay], warning => warnings.push(warning))).toEqual([
    { id: 'group', name: 'cordis:group', group: true, config: [{
      id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: {
        id: 'ptc', plugins: [{ id: 'browser', name: '@acme/browser' }],
      },
    }] },
  ])
  expect(warnings).toEqual([])
})

it('preserves custom name guards and replacement data when an official preset id is reused', () => {
  const config = { plugins: [{ name: '@deepseek-ai/dsh-cua', note: 'ordinary configuration data' }] }
  const custom = { id: 'preset', name: '@acme/custom-preset', config }
  const patches: PatchOptions[] = [
    { insert: [{ id: 'group', name: 'cordis:group', group: true, config: [
      { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'ptc', plugins: [] } },
    ] }] },
    { id: 'preset', name: custom.name, config },
    { id: 'group', config: [custom] },
    { id: 'preset', config: { ...config, preference: 'configured' } },
  ]
  expect(retireProfilePatches(patches)).toEqual(patches)
  const warnings: string[] = []
  expect(composeEntries([patches], warning => warnings.push(warning))).toEqual([
    { id: 'group', name: 'cordis:group', group: true, config: [{
      ...custom, config: { ...config, preference: 'configured' },
    }] },
  ])
  expect(warnings).toEqual([
    'patch: name mismatch for "preset" (expected "@deepseek-ai/dsh-agent-preset", got "@acme/custom-preset"), skipping',
  ])
})

function profileFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-retired-profile-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const home = join(dir, 'home')
  mkdirSync(home)
  const configPath = join(dir, 'cordis.yml')
  writeFileSync(configPath, '[]\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'retired-feature-test', dsh: { profile: { bundles: [] } } }))
  const profile: ProfileContext = {
    name: 'retired-feature-test', dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(dir, 'package.json'), cwd: dir, home, startedBundles: [], overlayPaths: [],
  }
  return { dir, configPath, profile }
}

it('boots a saved profile with former optional computer-operation rows and keeps its settings file byte-for-byte', async () => {
  const { dir, configPath, profile } = profileFixture()
  const pluginPath = join(dir, 'retained.mjs')
  writeFileSync(pluginPath, 'export function apply(ctx, config) { ctx.provide("retainedConfig", config) }\n')
  const original = [
    '# Keep user comments and former preferences in their source file.',
    '- id: action-cards',
    '  config: {enabled: true}',
    '- id: ui-cua',
    '  disabled: false',
    '- insert:',
    "    - {id: old-cua, name: '@deepseek-ai/dsh-cua-windows'}",
    "    - {id: old-telemetry, name: '@deepseek-ai/dsh-session-log-deepseek'}",
    `    - {id: retained, name: '${pathToFileURL(pluginPath).href}', config: {value: 42}}`,
    '',
  ].join('\n')
  writeFileSync(profile.patchPath, original)
  const warnings: string[] = []
  const ctx = await boot('retired-feature-test', configPath, readProfilePatches('test', profile), (host) => {
    host.provide('profileContext', profile)
    host.logger.exporter({ levels: { default: 3 }, export(message) {
      if (message.type === 'warn' || message.type === 'error') warnings.push(String(message.args[0]))
    } })
  })
  try {
    expect(ctx.get('retainedConfig')).toEqual({ value: 42 })
    expect([...ctx.loader.entries()].map(entry => entry.options.id)).not.toContain('old-cua')
    expect(warnings).toEqual([])
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(original)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('retains Loader import failures for unrelated user plugins during profile startup', async () => {
  const { dir, configPath, profile } = profileFixture()
  const missing = pathToFileURL(join(dir, 'unrelated-missing.mjs')).href
  const warnings: string[] = []
  const ctx = await boot('retired-feature-test', configPath, [{ insert: [{ id: 'missing', name: missing }] }], (host) => {
    host.provide('profileContext', profile)
    host.logger.exporter({ levels: { default: 3 }, export(message) {
      if (message.type === 'warn' || message.type === 'error') warnings.push(message.args.map(String).join(' '))
    } })
  })
  try {
    expect([...ctx.loader.entries()].some(entry => entry.options.id === 'missing')).toBe(true)
    expect(warnings.join('\n')).toContain('unrelated-missing.mjs')
  } finally {
    await ctx.fiber.dispose()
  }
})
