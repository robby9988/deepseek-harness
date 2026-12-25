import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { auditSkillDirectory, detectSkillPackGuides } from '@deepseek-ai/dsh-skill-audit'
import * as SkillPackPathfinder from '@deepseek-ai/dsh-skill-pack-pathfinder'
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const assets = fileURLToPath(new URL('../assets/', import.meta.url))
const expectedGuides = [
  'guides/data-experimentation.md',
  'guides/debugging-root-cause.md',
  'guides/decision-memo.md',
  'guides/engineering-architecture.md',
  'guides/negotiation-alignment.md',
  'guides/product-strategy.md',
  'guides/research-causality.md',
  'guides/security-threat-model.md',
]

describe('bundled Pathfinder Skill Pack', () => {
  it('ships a clean, zero-script layered Skill Pack with all 8 guides and concise description', async () => {
    const packDir = join(assets, 'pathfinder')
    expect(await readdir(assets)).toEqual(['pathfinder'])
    const report = await auditSkillDirectory(packDir)
    expect(report.riskLevel).toBe('clean')
    expect(report.blocked).toBe(false)
    expect(report.companionScripts).toEqual([])
    expect(report.findings).toEqual([])
    const guideFiles = (await readdir(join(packDir, 'guides'))).map(file => `guides/${file}`)
    expect(detectSkillPackGuides(guideFiles)).toEqual(expectedGuides)
    const raw = await readFile(join(packDir, 'SKILL.md'), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw)?.[1] ?? ''
    expect(frontmatter).toContain('disable-model-invocation: true')
  })

  it('registers manual-only by default and supports opting into model auto-invocation and disposal', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry)
      const fiber = await ctx.plugin(SkillPackPathfinder)
      const [summary] = await ctx.skills.list()
      expect(summary).toMatchObject({
        name: 'pathfinder',
        source: 'bundled',
        provider: 'dsh-pathfinder',
        invocation: { modelInvocable: false, userInvocable: true },
        resourceBase: { kind: 'directory', path: join(assets, 'pathfinder').split(sep).join('/') },
      })
      expect(summary!.description.length).toBeLessThanOrEqual(200)
      const loaded = await ctx.skills.get('pathfinder')
      expect(loaded?.content).toContain('# Pathfinder')
      for (const guide of expectedGuides) {
        expect(loaded?.content).toContain(guide)
      }
      await fiber.dispose()
      expect(await ctx.skills.list()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }

    const enabledCtx = new Context()
    try {
      await enabledCtx.plugin(SkillRegistry)
      await enabledCtx.plugin(SkillPackPathfinder, { modelInvocable: true })
      const [summary] = await enabledCtx.skills.list()
      expect(summary?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    } finally {
      await enabledCtx.fiber.dispose()
    }
  })

  it('loads relocated assets through a cordis.yml composition', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pathfinder-pack-'))
    const ctx = new Context()
    try {
      const external = join(root, 'assets')
      await cp(assets, external, { recursive: true })
      const configPath = join(root, 'cordis.yml')
      await writeFile(configPath, [
        "- name: '@deepseek-ai/dsh-skill'",
        "- name: '@deepseek-ai/dsh-skill-pack-pathfinder'",
        '  config:',
        `    assetRoot: ${JSON.stringify(external)}`,
        '',
      ].join('\n'))
      ctx.baseUrl = pathToFileURL(root).href + '/'
      await ctx.plugin(Loader)
      ctx.loader.builtins.include = Include
      const modules = new Map<string, unknown>([
        ['@deepseek-ai/dsh-skill', SkillRegistry],
        ['@deepseek-ai/dsh-skill-pack-pathfinder', SkillPackPathfinder],
      ])
      ctx.loader.internal = {
        version: 'v2',
        loadCache: new Map(),
        register() { throw new Error('unexpected register') },
        getOrCreateModuleJob() { throw new Error('unexpected module job') },
        resolveSync() { throw new Error('unexpected resolution') },
        load() { throw new Error('unexpected load') },
        async import(specifier: string) {
          if (!modules.has(specifier)) throw new Error(`Unexpected Loader import: ${specifier}`)
          return modules.get(specifier)
        },
      }
      await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
      await ctx.loader.await()
      const loaded = await ctx.skills.get('pathfinder')
      expect(loaded?.resourceBase).toEqual({ kind: 'directory', path: join(external, 'pathfinder').split(sep).join('/') })
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects relative assetRoot before registering', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry)
      expect(() => { SkillPackPathfinder.apply(ctx, { assetRoot: 'assets', modelInvocable: false }) }).toThrow('absolute directory')
      expect(await ctx.skills.list()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('omits missing or invalid SKILL.md persistently and warns once per distinct failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pathfinder-invalid-'))
    const ctx = new Context()
    const warnings: string[] = []
    try {
      ctx.logger.exporter({ levels: { default: 2 }, export: ({ type, args }) => { if (type === 'warn') warnings.push(String(args[0])) } })
      await ctx.plugin(SkillRegistry)
      await cp(assets, root, { recursive: true })
      const skillFile = join(root, 'pathfinder', 'SKILL.md')
      const original = await readFile(skillFile, 'utf8')
      const catalog = async () => {
        const snapshot = await ctx.skills.snapshot()
        return { complete: snapshot.complete, names: snapshot.skills.map(skill => skill.name) }
      }

      await rm(skillFile)
      let fiber = await ctx.plugin(SkillPackPathfinder, { assetRoot: root })
      expect(await catalog()).toEqual({ complete: true, names: [] })
      expect(warnings.at(-1)).toContain('ENOENT')
      await fiber.dispose()

      for (const [content, expected] of [
        ['# Missing frontmatter\n', 'has no YAML frontmatter'],
        ['---\nname: pathfinder\n---\nBody\n', 'has no description'],
        ['---\ndescription: ""\n---\nBody\n', 'has no description'],
        ['---\ndescription: [unclosed\n---\nBody\n', 'YAMLParseError'],
      ] as const) {
        await writeFile(skillFile, content)
        fiber = await ctx.plugin(SkillPackPathfinder, { assetRoot: root })
        expect(await catalog()).toEqual({ complete: true, names: [] })
        expect(warnings.at(-1)).toContain(expected)
        await fiber.dispose()
      }

      // Disappear after discovery invalidates catalog and logs once; aborted signal propagates immediately.
      await writeFile(skillFile, original)
      const spy = vi.spyOn(ctx.skills, 'registerProvider')
      await ctx.plugin(SkillPackPathfinder, { assetRoot: root })
      expect(await catalog()).toEqual({ complete: true, names: ['pathfinder'] })
      const countBefore = warnings.length
      await rm(skillFile)
      expect(await ctx.skills.get('pathfinder')).toBeUndefined()
      expect(warnings).toHaveLength(countBefore + 1)
      expect(await catalog()).toEqual({ complete: true, names: [] })
      expect(warnings).toHaveLength(countBefore + 1)
      const provider = spy.mock.calls[0]![0]({ signal: new AbortController().signal, invalidate: () => {} })
      await expect(provider.list({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retries transient read errors instead of omitting the skill permanently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pathfinder-retry-'))
    const ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry)
      await cp(assets, root, { recursive: true })
      const skillFile = join(root, 'pathfinder', 'SKILL.md')
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      const mockedRead = vi.mocked(readFile)
      const transient = new Error('locked')
      let failRead = true
      try {
        mockedRead.mockImplementation((path, options) => path === skillFile && failRead
          ? Promise.reject(transient)
          : actual.readFile(path, options))
        await ctx.plugin(SkillPackPathfinder, { assetRoot: root })
        const incomplete = await ctx.skills.snapshot()
        expect({ complete: incomplete.complete, names: incomplete.skills.map(skill => skill.name) })
          .toEqual({ complete: false, names: [] })
        failRead = false
        const recovered = await ctx.skills.snapshot()
        expect({ complete: recovered.complete, names: recovered.skills.map(skill => skill.name) })
          .toEqual({ complete: true, names: ['pathfinder'] })
        failRead = true
        await expect(ctx.skills.get('pathfinder')).rejects.toBe(transient)
      } finally {
        mockedRead.mockReset()
      }
      // Non-Error rejection also stays transient.
      await rm(skillFile)
      await mkdir(skillFile)
      await expect(ctx.skills.get('pathfinder')).rejects.toMatchObject({ code: 'EISDIR' })
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
