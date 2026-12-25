/** Bundled Pathfinder layered reasoning Skill Pack: manual-only by default with zero-script progressive guides. */

import { readFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BUNDLED_SKILL_RANK, type SkillCandidate } from '@deepseek-ai/dsh-skill'
import { parse as parseYaml } from 'yaml'

const SKILL_NAME = 'pathfinder'

/** Pathfinder Skill Pack configuration. */
export interface Config {
  /** Absolute assets directory containing the `pathfinder` skill folder; defaults to packaged assets. */
  assetRoot?: string
  /** Whether the model may auto-invoke `pathfinder` without explicit `/pathfinder`. @default false */
  modelInvocable?: boolean
}

/** Configuration after schema defaults apply. */
export interface ResolvedConfig extends Config {
  /** Whether the model may auto-invoke `pathfinder` without explicit `/pathfinder`. */
  modelInvocable: boolean
}

/** Validated Pathfinder configuration. */
export const Config: z<Config, ResolvedConfig> = z.object({
  assetRoot: z.string().min(1),
  modelInvocable: z.boolean().default(false),
})

/** Cordis plugin identity. */
export const name = 'skill-pack-pathfinder'
/** Registry used by the bundled provider. */
export const inject = ['skills']

function parseSkill(raw: string, path: string): { description: string; content: string } {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (frontmatter?.[1] === undefined) throw new Error(`skill-pack-pathfinder: ${path} has no YAML frontmatter`)
  const metadata: unknown = parseYaml(frontmatter[1])
  const description = typeof metadata === 'object' && metadata !== null && 'description' in metadata
    ? metadata.description : undefined
  if (typeof description !== 'string' || description.length === 0) {
    throw new Error(`skill-pack-pathfinder: ${path} has no description`)
  }
  return { description, content: raw.slice(frontmatter[0].length).trim() }
}

type SkillRead =
  | { readonly kind: 'loaded'; readonly description: string; readonly content: string }
  | { readonly kind: 'failed'; readonly error: unknown; readonly persistent: boolean }

function persistentReadFailure(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Register the `pathfinder` layered Skill Pack provider reading `pathfinder/SKILL.md` from `assetRoot`.
 * It defaults to manual `/pathfinder` invocation (`modelInvocable: false`) so it consumes zero catalog
 * prompt tokens until the user invokes it or enables model auto-invocation. Missing or invalid skill
 * files are reported once as warnings and omitted from a complete catalog; transient read errors keep
 * discovery incomplete so the registry retries.
 * @param ctx - Context carrying the skill registry.
 * @param config - Resolved configuration; `assetRoot` falls back to packaged assets.
 * @throws When `assetRoot` is not absolute.
 */
export function apply(ctx: Context, config: ResolvedConfig): void {
  const assetRoot = config.assetRoot ?? fileURLToPath(new URL('../assets/', import.meta.url))
  if (!isAbsolute(assetRoot)) throw new Error('skill-pack-pathfinder: assetRoot must be an absolute directory')
  const reportedFailures = new Map<string, string>()

  function failed(error: unknown, persistent: boolean): SkillRead {
    const failure = String(error)
    if (reportedFailures.get(SKILL_NAME) !== failure) {
      reportedFailures.set(SKILL_NAME, failure)
      ctx.logger.warn(`skill-pack-pathfinder: skill "${SKILL_NAME}" is unavailable: ${failure}`)
    }
    return { kind: 'failed', error, persistent }
  }

  async function readSkill(signal: AbortSignal | undefined): Promise<SkillRead> {
    const path = join(assetRoot, SKILL_NAME, 'SKILL.md')
    let raw: string
    try {
      raw = await readFile(path, { encoding: 'utf8', signal })
    } catch (error) {
      if (signal?.aborted === true) throw error
      return failed(error, persistentReadFailure(error))
    }
    let skill: { description: string; content: string }
    try {
      skill = parseSkill(raw, path)
    } catch (error) {
      return failed(error, true)
    }
    reportedFailures.delete(SKILL_NAME)
    return { kind: 'loaded', ...skill }
  }

  ctx.skills.registerProvider(control => ({
    name: 'dsh-pathfinder',
    async list(options) {
      const read = await readSkill(options.signal)
      if (read.kind === 'failed') {
        return { candidates: [], complete: read.persistent }
      }
      const directory = join(assetRoot, SKILL_NAME)
      const candidate: SkillCandidate = {
        name: SKILL_NAME,
        description: read.description,
        invocation: { modelInvocable: config.modelInvocable, userInvocable: true },
        provider: 'dsh-pathfinder',
        source: 'bundled',
        rank: BUNDLED_SKILL_RANK,
        resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
        locator: join(directory, 'SKILL.md'),
      }
      return { candidates: [candidate], complete: true }
    },
    async get(candidate, options) {
      const { rank: _rank, locator: _locator, ...summary } = candidate
      const read = await readSkill(options.signal)
      if (read.kind === 'failed') {
        if (!read.persistent) throw read.error
        control.invalidate()
        return undefined
      }
      return { ...summary, content: read.content }
    },
  }))
}
