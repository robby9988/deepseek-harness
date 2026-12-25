/**
 * Canonical workspace-key resolution that maps a Git repository and all of its
 * linked worktrees to one shared project memory key.
 *
 * @module @deepseek-ai/dsh-memory/workspace-key
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { MemoryWorkspaceKey, type MemoryResolvedWorkspace } from './types.ts'

/** Normalize path separators, strip redundant trailing slashes, and lowercase Windows drive letters. */
function canonicalizePath(input: string): string {
  let normalized = input.replaceAll('\\', '/')
  /* v8 ignore next -- non-win32 branch executes on POSIX hosts */
  if (process.platform === 'win32') {
    normalized = normalized.replace(/^([A-Za-z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
  }
  return normalized
}

/** Build a filesystem-safe slug from a canonical directory path. */
function makeSlug(pathValue: string): string {
  const leaf = basename(pathValue)
  const raw = leaf === '.git' ? basename(dirname(pathValue)) : leaf
  const cleaned = raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '')
  return (cleaned.length > 0 ? cleaned : 'workspace').slice(0, 32)
}

/** Inspect whether a path exists as a file or directory using the optional `FileSystem` seam. */
async function probeEntry(
  targetPath: string,
  fs: FileSystem | undefined,
  signal: AbortSignal | undefined,
): Promise<'file' | 'directory' | undefined> {
  if (fs !== undefined) {
    const target = await fs.resolve(targetPath, signal === undefined ? undefined : { signal })
    const info = await fs.stat(target, signal)
    if (info === undefined) return undefined
    return info.type === 'directory' ? 'directory' : info.type === 'file' ? 'file' : undefined
  }
  try {
    const info = await stat(targetPath)
    /* v8 ignore next -- native stat only observes regular files and directories in tests */
    return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

/** Read UTF-8 file text through the optional `FileSystem` seam or Node fallback. */
async function readText(
  targetPath: string,
  fs: FileSystem | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (fs !== undefined) {
    const target = await fs.resolve(targetPath, signal === undefined ? undefined : { signal })
    return fs.readText(target, signal)
  }
  return readFile(targetPath, 'utf8')
}

/**
 * Walk upward from `cwd` to locate the enclosing Git repository and resolve its
 * shared `.git` common directory across linked worktrees. Outside Git, falls
 * back to canonicalized `cwd`.
 * @param cwd - starting working directory path.
 * @param fs - optional filesystem service; falls back to `node:fs/promises`.
 * @param signal - optional cancellation signal forwarded to filesystem probes.
 * @returns canonical workspace key, project root, and optional shared `.git` directory.
 */
export async function resolveWorkspaceKey(
  cwd: string,
  fs?: FileSystem,
  signal?: AbortSignal,
): Promise<MemoryResolvedWorkspace> {
  signal?.throwIfAborted()
  const start = resolve(cwd)
  let current = start
  while (true) {
    signal?.throwIfAborted()
    const gitMarker = join(current, '.git')
    const kind = await probeEntry(gitMarker, fs, signal)
    if (kind === 'directory') {
      const canonicalRoot = canonicalizePath(current)
      const canonicalGit = canonicalizePath(gitMarker)
      const hash = createHash('sha256').update(canonicalGit).digest('hex').slice(0, 10)
      return {
        workspaceKey: MemoryWorkspaceKey(`${makeSlug(canonicalGit)}-${hash}`),
        projectRoot: canonicalRoot,
        sharedGitDir: canonicalGit,
      }
    }
    if (kind === 'file') {
      const content = await readText(gitMarker, fs, signal)
      const match = /^gitdir:\s*(.+)$/im.exec(content)
      if (match?.[1] !== undefined) {
        const gitDir = resolve(current, match[1].trim())
        const commonDirPath = join(gitDir, 'commondir')
        const commonKind = await probeEntry(commonDirPath, fs, signal)
        const sharedPath = commonKind === 'file'
          ? resolve(gitDir, (await readText(commonDirPath, fs, signal)).trim())
          : gitDir
        const canonicalRoot = canonicalizePath(current)
        const canonicalGit = canonicalizePath(sharedPath)
        const hash = createHash('sha256').update(canonicalGit).digest('hex').slice(0, 10)
        return {
          workspaceKey: MemoryWorkspaceKey(`${makeSlug(canonicalGit)}-${hash}`),
          projectRoot: canonicalRoot,
          sharedGitDir: canonicalGit,
        }
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const canonicalFallback = canonicalizePath(start)
  const hash = createHash('sha256').update(canonicalFallback).digest('hex').slice(0, 10)
  return {
    workspaceKey: MemoryWorkspaceKey(`${makeSlug(canonicalFallback)}-${hash}`),
    projectRoot: canonicalFallback,
  }
}
