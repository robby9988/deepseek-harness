/** The frontmatter fields the market lists and installs one skill by. */

import { parse } from 'yaml'
import { z } from 'zod'
import { isSkillName } from '@deepseek-ai/dsh-skill'

/** Name and description one `SKILL.md` declares. */
export interface SkillFrontmatter {
  readonly name: string
  readonly description: string
}

/** The fields one frontmatter block must carry for the market to list its skill. */
const FIELDS = z.object({ name: z.string(), description: z.string() })

/**
 * Read the `name` and `description` one `SKILL.md` document declares.
 * @param document - the whole file.
 * @returns the declared fields, or `undefined` when the document opens no frontmatter block, the block is not YAML,
 *   or the name and description are not the ones a skill installs under.
 */
export function parseSkillFrontmatter(document: string): SkillFrontmatter | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(document)
  if (block === null) return undefined
  let fields: unknown
  try {
    fields = parse(block[1] as string)
  } catch (_invalidYaml) {
    return undefined
  }
  const parsed = FIELDS.safeParse(fields)
  if (!parsed.success) return undefined
  const { name, description } = parsed.data
  if (!isSkillName(name) || description.trim() === '') return undefined
  return { name, description }
}
