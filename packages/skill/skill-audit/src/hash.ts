/**
 * Version 2 skill tree hashing: path normalization, content hashing, and
 * directory reading for skill trees.
 * @module @deepseek-ai/dsh-skill-audit/hash
 */

import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'

import { SkillAuditError } from './error.ts'
import type { SkillTreeInput } from './types.ts'

/** Root-level file left out of every v2 tree hash. */
const EXCLUDED_ROOT_FILE = 'metadata.json'

/** Directories left out of every v2 tree hash. */
const EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set(['.git', '__pycache__', '__pypackages__'])

/** Windows device names that cannot be used as file or directory names. */
const WINDOWS_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

/** Byte value of `\r`. */
const CARRIAGE_RETURN = 0x0d

/** Byte value of `\n`. */
const LINE_FEED = 0x0a

/**
 * Whether one path segment names a Windows reserved device, with or without an extension.
 * @param segment - one path segment without separators.
 * @returns whether Windows rejects the segment as a file or directory name.
 */
export function isWindowsReservedDeviceName(segment: string): boolean {
  const dot = segment.indexOf('.')
  return WINDOWS_RESERVED_DEVICE_NAMES.has((dot === -1 ? segment : segment.slice(0, dot)).toUpperCase())
}

/**
 * Normalize one skill-relative path for hashing and auditing.
 * @param relativePath - path relative to the skill root, using either separator.
 * @returns the path with `/` separators and no leading `./`.
 * @throws {SkillAuditError} `SKILL_AUDIT_INVALID_PATH` for absolute paths, drive letters, `..` segments,
 * empty segments, NUL bytes, and Windows reserved device names.
 */
export function normalizeSkillRelativePath(relativePath: string): string {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
  const unsafe = normalized.startsWith('/')
    || /^[A-Za-z]:/u.test(normalized)
    || normalized.includes('\0')
    || normalized.split('/').some(segment =>
      segment === ''
      || segment === '..'
      || segment.includes(':')
      || segment.endsWith('.')
      || segment.endsWith(' ')
      || isWindowsReservedDeviceName(segment))
  if (unsafe) throw new SkillAuditError(`unsafe skill relative path: ${relativePath}`, 'SKILL_AUDIT_INVALID_PATH')
  return normalized
}

/**
 * Detect layered Skill Pack guide documents (`guides/<...>.md`) inside a skill file list.
 * Normalizes path separators, ignores unsafe paths, and excludes `SKILL.md`.
 * @param paths - candidate skill-relative paths from a directory listing, archive, or map.
 * @returns deduplicated, lexicographically sorted guide paths using `/` separators.
 */
export function detectSkillPackGuides(paths: readonly string[]): string[] {
  const guides = new Set<string>()
  for (const rawPath of paths) {
    let normalized: string
    try {
      normalized = normalizeSkillRelativePath(rawPath)
    } catch (error) {
      // Unsafe paths are skipped during guide discovery; auditing reports them separately.
      void error
      continue
    }
    const lower = normalized.toLowerCase()
    const basename = lower.slice(lower.lastIndexOf('/') + 1)
    if (lower.startsWith('guides/') && lower.endsWith('.md') && basename !== 'skill.md') {
      guides.add(normalized)
    }
  }
  return [...guides].sort((left, right) => (left < right ? -1 : 1))
}

/**
 * Whether content bytes hold a NUL byte, which the v2 hash treats as binary.
 * @param bytes - file content.
 * @returns whether the content is binary.
 */
export function isBinaryBytes(bytes: Uint8Array): boolean {
  return bytes.includes(0)
}

/**
 * Compute the v2 tree hash of a skill's files.
 *
 * Each file contributes `path`, a NUL byte, its byte length in decimal, a NUL byte, and its
 * content to one SHA-256 stream, in ascending UTF-8 byte order of the normalized path. Text
 * content uses `\n` line endings; binary content is hashed unchanged.
 * @param files - file contents keyed by skill-relative path.
 * @returns the lowercase 64-character hexadecimal digest.
 * @throws {SkillAuditError} `SKILL_AUDIT_INVALID_PATH` when a key is not a safe relative path.
 */
export function computeSkillTreeHash(files: SkillTreeInput): string {
  const entries: Array<{ readonly pathBytes: Buffer; readonly content: Uint8Array }> = []
  for (const [relativePath, content] of Object.entries(files)) {
    const normalized = normalizeSkillRelativePath(relativePath)
    if (isExcludedSkillPath(normalized)) continue
    entries.push({ pathBytes: Buffer.from(normalized, 'utf8'), content: toHashedBytes(content) })
  }
  entries.sort((left, right) => Buffer.compare(left.pathBytes, right.pathBytes))
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.pathBytes)
    hash.update('\0', 'utf8')
    hash.update(String(entry.content.length), 'utf8')
    hash.update('\0', 'utf8')
    hash.update(entry.content)
  }
  return hash.digest('hex')
}

/**
 * Compute the v2 hash of one skill file.
 * @param content - file content.
 * @param path - skill-relative path recorded in the digest.
 * @returns the lowercase 64-character hexadecimal digest.
 * @throws {SkillAuditError} `SKILL_AUDIT_INVALID_PATH` when `path` is not a safe relative path.
 */
export function computeSkillFileHash(content: string | Uint8Array, path = 'SKILL.md'): string {
  return computeSkillTreeHash({ [path]: content })
}

/**
 * Read every hashed file of a skill directory.
 *
 * Root `metadata.json` and the `.git`, `__pycache__`, and `__pypackages__` directories are left
 * out. A symlink is followed only when it resolves inside the directory, stays out of `.git`,
 * and does not re-enter a directory that is already part of the tree; every other symlink fails
 * the read.
 * @param dir - skill root directory.
 * @returns file contents keyed by skill-relative path with `/` separators.
 * @throws {SkillAuditError} `SKILL_AUDIT_SYMLINK_ESCAPE` for a symlink that escapes, enters `.git`,
 * re-enters an included directory, or does not resolve.
 */
export async function readSkillDirectory(dir: string): Promise<Record<string, Uint8Array>> {
  const realSkillDir = await realpath(dir)
  const rootPrefix = join(realSkillDir, sep)
  const visited = new Set<string>()
  const files: Record<string, Uint8Array> = {}
  await collectSkillFiles(realSkillDir, '', rootPrefix, visited, files)
  return files
}

/**
 * Compute the v2 tree hash of a skill directory on disk.
 * @param dir - skill root directory.
 * @returns the lowercase 64-character hexadecimal digest.
 * @throws {SkillAuditError} `SKILL_AUDIT_INVALID_PATH` or `SKILL_AUDIT_SYMLINK_ESCAPE` for an unsafe tree.
 */
export async function computeSkillFolderHash(dir: string): Promise<string> {
  return computeSkillTreeHash(await readSkillDirectory(dir))
}

/** Whether a normalized path is left out of every v2 tree hash. */
function isExcludedSkillPath(normalizedPath: string): boolean {
  return normalizedPath === EXCLUDED_ROOT_FILE
    || normalizedPath.split('/').slice(0, -1).some(segment => EXCLUDED_DIRECTORIES.has(segment))
}

/** Convert one input value to the bytes the v2 hash digests. */
function toHashedBytes(content: string | Uint8Array): Uint8Array {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  return isBinaryBytes(bytes) ? bytes : withLineFeeds(bytes)
}

/** Rewrite `\r\n` to `\n` without touching any other byte. */
function withLineFeeds(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const normalized = new Uint8Array(bytes.length)
  let length = 0
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = view.getUint8(index)
    if (byte === CARRIAGE_RETURN && index + 1 < bytes.length && view.getUint8(index + 1) === LINE_FEED) continue
    normalized[length] = byte
    length += 1
  }
  return normalized.subarray(0, length)
}

/** Skill-relative path of one directory entry. */
function relativePathOf(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}/${name}`
}

/**
 * Collect one directory's files. Plain entries run first so that a symlinked directory is
 * recognized as a re-entry whenever its target is already part of the tree.
 */
async function collectSkillFiles(
  currentDir: string,
  prefix: string,
  rootPrefix: string,
  visited: Set<string>,
  files: Record<string, Uint8Array>,
): Promise<void> {
  visited.add(currentDir)
  const symlinks: string[] = []
  for (const name of (await readdir(currentDir)).sort()) {
    const absolute = join(currentDir, name)
    const relativePath = relativePathOf(prefix, name)
    const stats = await lstat(absolute)
    if (stats.isSymbolicLink()) {
      symlinks.push(name)
      continue
    }
    if (stats.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(name)) await collectSkillFiles(absolute, relativePath, rootPrefix, visited, files)
      continue
    }
    if (!stats.isFile()) {
      throw new SkillAuditError(`unsupported non-regular file in skill directory: ${relativePath}`, 'SKILL_AUDIT_INVALID_PATH')
    }
    if (!isExcludedSkillPath(relativePath)) files[relativePath] = await readFile(absolute)
  }
  for (const name of symlinks) {
    await collectSkillLink(join(currentDir, name), relativePathOf(prefix, name), name, rootPrefix, visited, files)
  }
}

/** Collect one symlinked entry after checking that it stays inside the skill directory. */
async function collectSkillLink(
  absolute: string,
  relativePath: string,
  name: string,
  rootPrefix: string,
  visited: Set<string>,
  files: Record<string, Uint8Array>,
): Promise<void> {
  let target: string
  try {
    target = await realpath(absolute)
  } catch (error) {
    throw new SkillAuditError(`skill symlink does not resolve: ${relativePath}`, 'SKILL_AUDIT_SYMLINK_ESCAPE', { cause: error })
  }
  if (!target.startsWith(rootPrefix)) {
    throw new SkillAuditError(`skill symlink escapes the skill directory: ${relativePath}`, 'SKILL_AUDIT_SYMLINK_ESCAPE')
  }
  if (target.slice(rootPrefix.length).split(sep).includes('.git')) {
    throw new SkillAuditError(`skill symlink enters .git: ${relativePath}`, 'SKILL_AUDIT_SYMLINK_ESCAPE')
  }
  if (EXCLUDED_DIRECTORIES.has(name)) return
  const targetStats = await stat(target)
  if (!targetStats.isDirectory()) {
    if (!targetStats.isFile()) {
      throw new SkillAuditError(`unsupported non-regular file in skill directory: ${relativePath}`, 'SKILL_AUDIT_INVALID_PATH')
    }
    if (!isExcludedSkillPath(relativePath)) files[relativePath] = await readFile(target)
    return
  }
  if (visited.has(target)) {
    throw new SkillAuditError(`skill symlink re-enters an included directory: ${relativePath}`, 'SKILL_AUDIT_SYMLINK_ESCAPE')
  }
  await collectSkillFiles(target, relativePath, rootPrefix, visited, files)
}
