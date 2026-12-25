/**
 * `skills-lock.json` version 2 codec: strict parsing and canonical serialization.
 * @module @deepseek-ai/dsh-skill-audit/lock
 */

import { SkillAuditError } from './error.ts'
import type { SkillLockEntry, SkillLockSourceType, SkillsLockFile } from './types.ts'

/** Accepted values of `sourceType`. */
const SOURCE_TYPES: ReadonlySet<string> = new Set<SkillLockSourceType>(['github', 'git', 'well-known', 'dsh-index', 'local'])

/** Optional entry fields that must be strings when present. */
const OPTIONAL_STRING_FIELDS = [
  'sourceUrl', 'ref', 'commit', 'skillPath', 'skillName', 'version', 'via', 'wellKnownDigest',
] as const

/** Keys rejected in lock files to prevent prototype pollution. */
const FORBIDDEN_LOCK_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Entry fields this codec writes; any other field of a parsed entry is dropped. */
type MutableSkillLockEntry = { -readonly [Key in keyof SkillLockEntry]: SkillLockEntry[Key] }

/**
 * Parse a `skills-lock.json` version 2 document.
 * @param raw - file contents.
 * @returns the validated lock file without fields the format does not define.
 * @throws {SkillAuditError} `SKILL_AUDIT_INVALID_LOCK` for invalid JSON, another version, or an entry that breaks the format.
 */
export function parseSkillsLock(raw: string): SkillsLockFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new SkillAuditError('skills-lock.json is not valid JSON', 'SKILL_AUDIT_INVALID_LOCK', { cause: error })
  }
  if (!isJsonObject(parsed)) throw invalidLock(`the document must be a JSON object, not ${describe(parsed)}`)
  if (parsed.version === 1) {
    throw invalidLock('version 1 skills-lock.json is no longer supported; upgrade to version 2')
  }
  if (parsed.version !== 2) throw invalidLock(`version must be 2, not ${describe(parsed.version)}`)
  const skillsValue = parsed.skills
  if (!isJsonObject(skillsValue)) throw invalidLock(`skills must be a JSON object, not ${describe(skillsValue)}`)
  const skills: Record<string, SkillLockEntry> = Object.create(null) as Record<string, SkillLockEntry>
  for (const [name, value] of Object.entries(skillsValue)) {
    if (name === '' || FORBIDDEN_LOCK_KEYS.has(name)) {
      throw invalidLock(`skills key ${JSON.stringify(name)} is not allowed`)
    }
    skills[name] = parseSkillLockEntry(name, value)
  }
  return { version: 2, skills }
}

/**
 * Serialize a lock file canonically, with every object key sorted.
 * @param lock - lock file to write.
 * @returns two-space indented JSON with one trailing newline.
 */
export function stringifySkillsLock(lock: SkillsLockFile): string {
  return `${JSON.stringify(sortKeys(lock), null, 2)}\n`
}

/** Validate one entry of the `skills` map. */
function parseSkillLockEntry(name: string, value: unknown): SkillLockEntry {
  if (!isJsonObject(value)) throw invalidLock(`skills.${name} must be a JSON object, not ${describe(value)}`)
  const source = value.source
  if (typeof source !== 'string' || source === '') throw invalidLock(`skills.${name}.source must be a non-empty string`)
  const sourceType = value.sourceType
  if (!isSkillLockSourceType(sourceType)) throw invalidLock(`skills.${name}.sourceType is not a known source type`)
  const computedHash = value.computedHash
  if (typeof computedHash !== 'string' || computedHash === '') {
    throw invalidLock(`skills.${name}.computedHash must be a non-empty string`)
  }
  const entry: MutableSkillLockEntry = { source, sourceType, computedHash }
  for (const field of OPTIONAL_STRING_FIELDS) {
    const fieldValue = value[field]
    if (fieldValue === undefined) continue
    if (typeof fieldValue !== 'string') throw invalidLock(`skills.${name}.${field} must be a string`)
    entry[field] = fieldValue
  }
  if (value.computedHashScope !== undefined) {
    if (value.computedHashScope !== 'skill-file') throw invalidLock(`skills.${name}.computedHashScope must be "skill-file"`)
    entry.computedHashScope = 'skill-file'
  }
  if (value.installMode !== undefined) {
    if (value.installMode !== 'copy') throw invalidLock(`skills.${name}.installMode must be "copy"`)
    entry.installMode = 'copy'
  }
  return entry
}

/** Whether a value is a plain JSON object. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value names a source type of the format. */
function isSkillLockSourceType(value: unknown): value is SkillLockSourceType {
  return typeof value === 'string' && SOURCE_TYPES.has(value)
}

/** Recursively order every object's keys by UTF-16 code unit, the order `a < b` defines. */
function sortKeys(value: unknown): unknown {
  if (!isJsonObject(value)) return value
  const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(value).sort()) {
    if (FORBIDDEN_LOCK_KEYS.has(key)) continue
    sorted[key] = sortKeys(value[key])
  }
  return sorted
}

/** Name a rejected value for the failure message. */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : typeof value
}

/** Build one invalid-lock failure. */
function invalidLock(message: string): SkillAuditError {
  return new SkillAuditError(`invalid skills-lock.json: ${message}`, 'SKILL_AUDIT_INVALID_LOCK')
}
