/**
 * `SKILL.md` frontmatter parsing for managed skills, accepting the fields and
 * invocation defaults of the local filesystem provider.
 * @module @deepseek-ai/dsh-skill-manager/frontmatter
 */

import { parse as parseYaml } from 'yaml'
import { isSkillName, type SkillInvocationPolicy } from '@deepseek-ai/dsh-skill'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** One parsed managed `SKILL.md`. */
export interface SkillDocument {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: SkillInvocationPolicy
  /** Markdown instructions after the frontmatter, trimmed like the local provider's body. */
  readonly body: string
}

function invalid(reason: string): RemoteError<'skill-manager/invalid-request'> {
  return new RemoteError('skill-manager/invalid-request', reason, { field: 'files', reason })
}

/**
 * Parse and validate one managed `SKILL.md`.
 * @param raw - complete file content.
 * @param expectedName - skill name the caller addresses; the frontmatter name must equal it.
 * @returns the parsed document.
 * @throws {RemoteError} `skill-manager/invalid-request` when the frontmatter is missing, malformed, or names another skill.
 */
export function parseSkillDocument(raw: string, expectedName: string): SkillDocument {
  const parsed = parseFrontmatter(raw)
  if (parsed === undefined) throw invalid('SKILL.md requires YAML frontmatter delimited by --- lines')
  const name = stringField(parsed.data, 'name')
  if (name === undefined) throw invalid('SKILL.md frontmatter requires a non-empty name')
  if (!isSkillName(name)) throw invalid(`SKILL.md frontmatter name "${name}" is not a kebab-case skill name`)
  if (name !== expectedName) {
    throw invalid(`SKILL.md frontmatter name "${name}" does not match the requested name "${expectedName}"`)
  }
  const description = stringField(parsed.data, 'description')
  if (description === undefined) throw invalid('SKILL.md frontmatter requires a non-empty description')
  const whenToUse = stringField(parsed.data, 'whenToUse')
  let invocation: SkillInvocationPolicy
  try {
    invocation = parseInvocationPolicy(parsed.data)
  } catch (error) {
    throw invalid(`SKILL.md frontmatter is invalid: ${String(error)}`)
  }
  return {
    name,
    description,
    ...whenToUse === undefined ? {} : { whenToUse },
    invocation,
    body: parsed.body.trim(),
  }
}

function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  if (raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return undefined
  let parsed: unknown
  try {
    parsed = parseYaml(raw.slice(start, closing.start))
  } catch (error) {
    throw invalid(`SKILL.md frontmatter is not valid YAML: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw invalid('SKILL.md frontmatter must be a mapping of fields')
  }
  return { data: parsed as Record<string, unknown>, body: raw.slice(closing.bodyStart) }
}

function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (true) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseInvocationPolicy(data: Record<string, unknown>): SkillInvocationPolicy {
  rejectLegacyInvocationKey(data, 'disableModelInvocation', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'modelInvocable', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'userInvocable', 'user-invocable')
  return {
    modelInvocable: frontmatterBoolean(data, 'disable-model-invocation') !== true,
    userInvocable: frontmatterBoolean(data, 'user-invocable') !== false,
  }
}

function rejectLegacyInvocationKey(data: Record<string, unknown>, legacy: string, canonical: string): void {
  if (Object.hasOwn(data, legacy)) {
    throw new TypeError(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
  }
}

function frontmatterBoolean(data: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(data, key)) return undefined
  const value = data[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}
