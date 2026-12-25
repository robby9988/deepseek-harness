/**
 * Filesystem layout, atomic Markdown writes, path fingerprinting, and delimiter escaping.
 *
 * @module @deepseek-ai/dsh-memory-local/files
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import {
  MemoryError,
  type MemoryId,
  type MemoryScope,
  type MemoryWorkspaceKey,
  type VerifiedPathDigest,
} from '@deepseek-ai/dsh-memory'

const MAX_FINGERPRINT_BYTES = 16 * 1024 * 1024
const SAFE_ENTRY_ID = /^[a-zA-Z0-9._-]+$/

/** Resolved filesystem layout for one memory scope directory. */
export interface ScopeLayout {
  readonly dir: string
  readonly indexPath: string
  readonly entriesDir: string
  entryPath(id: MemoryId): string
}

/**
 * Validate a caller-supplied entry id so it cannot escape the scope `entries/` directory.
 * @param id - candidate entry id.
 * @throws {@link MemoryError} with `MEMORY_INVALID_INPUT` when the id contains unsafe characters.
 */
export function assertSafeEntryId(id: string): void {
  if (!SAFE_ENTRY_ID.test(id) || id === '.' || id === '..') {
    throw new MemoryError(`invalid memory id: ${JSON.stringify(id)}`, 'MEMORY_INVALID_INPUT')
  }
}

/**
 * Compute directory and file paths for either the user scope or one project workspace scope.
 * @param root - configured local memory root directory.
 * @param scope - `'user'` or `'project'`.
 * @param workspaceKey - required when `scope === 'project'`.
 * @returns resolved scope directory, `MEMORY.md` path, `entries/` directory, and per-entry path helper.
 */
export function resolveScopeLayout(
  root: string,
  scope: MemoryScope,
  workspaceKey: MemoryWorkspaceKey | undefined,
): ScopeLayout {
  const dir = scope === 'user'
    ? join(root, 'user')
    : join(root, 'projects', requireWorkspaceKey(workspaceKey))
  const entriesDir = join(dir, 'entries')
  return {
    dir,
    indexPath: join(dir, 'MEMORY.md'),
    entriesDir,
    entryPath: (id: MemoryId): string => {
      assertSafeEntryId(id)
      return join(entriesDir, `${id}.md`)
    },
  }
}

/** Require a non-empty workspace key for project-scoped operations. */
function requireWorkspaceKey(workspaceKey: MemoryWorkspaceKey | undefined): MemoryWorkspaceKey {
  if (workspaceKey === undefined) {
    throw new MemoryError('project-scoped memory requires a workspaceKey', 'MEMORY_INVALID_INPUT')
  }
  return workspaceKey
}

/**
 * Atomically write UTF-8 text by writing a sibling temp file and renaming it into place.
 * @param filePath - destination path.
 * @param content - complete UTF-8 file text.
 */
export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
  } catch (error) {
    await removeIfExists(tempPath)
    throw new MemoryError(`failed to write memory file ${filePath}`, 'MEMORY_STORAGE_ERROR', { cause: error })
  }
}

/**
 * Remove a file if it exists, ignoring `ENOENT`.
 * @param filePath - target file path.
 * @returns `true` if a file was deleted, `false` if it was already absent.
 */
export async function removeIfExists(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * List `.md` files inside a scope's `entries/` directory.
 * @param entriesDir - directory to scan.
 * @returns sorted absolute paths to `.md` files, or empty when the directory does not exist.
 */
export async function listEntryMarkdownFiles(entriesDir: string): Promise<string[]> {
  try {
    const names = await readdir(entriesDir)
    return names
      .filter(name => name.endsWith('.md'))
      .sort()
      .map(name => join(entriesDir, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/**
 * Read a UTF-8 text file from disk.
 * @param filePath - file path to read.
 * @returns decoded UTF-8 file contents.
 */
export async function readUtf8File(filePath: string): Promise<string> {
  return readFile(filePath, 'utf8')
}

/**
 * Normalize a stored verified-path label to forward slashes.
 * @param rawPath - raw path label supplied by a caller or stored record.
 * @returns trimmed path string using `/` separators.
 */
export function normalizePathLabel(rawPath: string): string {
  return rawPath.trim().replaceAll('\\', '/')
}

/**
 * Compute existence, byte size, and SHA-256 digest for one referenced file path.
 * Relative paths resolve against `projectRoot`.
 * @param rawPath - stored or caller-supplied path.
 * @param projectRoot - base directory for relative paths.
 * @param fs - optional harness filesystem service.
 * @param signal - optional cancellation signal.
 * @returns verified path digest record.
 */
export async function fingerprintPath(
  rawPath: string,
  projectRoot: string,
  fs: FileSystem | undefined,
  signal: AbortSignal | undefined,
): Promise<VerifiedPathDigest> {
  const label = normalizePathLabel(rawPath)
  const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(projectRoot, rawPath)
  if (fs !== undefined) {
    try {
      const target = await fs.resolve(resolvedPath, signal === undefined ? undefined : { signal })
      const info = await fs.stat(target, signal)
      if (info === undefined) return { path: label, exists: false }
      if (info.type !== 'file') return { path: label, exists: true }
      if (info.size !== undefined && info.size > MAX_FINGERPRINT_BYTES) {
        return { path: label, exists: true, size: info.size }
      }
      const bytes = await fs.readBytes(target, signal, MAX_FINGERPRINT_BYTES)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return { path: label, exists: true, size: bytes.byteLength, sha256 }
    } catch (error) {
      signal?.throwIfAborted()
      const code = (error as NodeJS.ErrnoException).code
      if (
        code === 'ENOENT'
        || code === 'ENOTDIR'
        || code === 'EACCES'
        || code === 'EPERM'
        || code === 'FS_OUTSIDE_ROOT'
        || code === 'FS_NOT_FOUND'
        || code === 'OUT_OF_SCOPE'
      ) {
        return { path: label, exists: false }
      }
      throw error
    }
  }
  try {
    const info = await stat(resolvedPath)
    if (!info.isFile()) return { path: label, exists: true }
    if (info.size > MAX_FINGERPRINT_BYTES) {
      return { path: label, exists: true, size: info.size }
    }
    const bytes = await readFile(resolvedPath)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return { path: label, exists: true, size: info.size, sha256 }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return { path: label, exists: false }
    throw error
  }
}

/**
 * Neutralize literal `</system-reminder>` closing tags so memory text cannot break out of a wrapper.
 * @param text - rendered memory index text.
 * @returns escaped text safe to embed inside `<system-reminder>...</system-reminder>`.
 */
export function escapeSystemReminder(text: string): string {
  return text.replaceAll(/<\/system-reminder>/gi, '<\\/system-reminder>')
}
