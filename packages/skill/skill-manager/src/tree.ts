/**
 * Decoding, bounded validation, staging, and atomic directory replacement for
 * managed skill trees.
 * @module @deepseek-ai/dsh-skill-manager/tree
 */

import { randomBytes } from 'node:crypto'
import { cp, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { normalizeSkillRelativePath } from '@deepseek-ai/dsh-skill-audit'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Permission bits of directories the manager creates for user-owned skill data. */
const DIRECTORY_MODE = 0o700
/** Permission bits of files the manager writes for user-owned skill data. */
const FILE_MODE = 0o600
/** Windows reports transient interference with a directory rename through these codes. */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const RENAME_RETRY_INITIAL_MS = 20
const RENAME_RETRY_MAX_MS = 200
const RENAME_RETRY_LIMIT = 8

/** Install bounds applied before anything reaches disk. */
export interface SkillTreeLimits {
  readonly maxFiles: number
  readonly maxSkillBytes: number
}

/** Decoded proposal of one skill tree. */
export interface DecodedSkillTree {
  /** File bytes keyed by normalized skill-relative path. */
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly totalBytes: number
}

/** Callbacks of one directory replacement. */
export interface SkillDirectorySwap {
  /** Runs after the new directory is in place and before the previous one is discarded. */
  readonly commit: () => Promise<void>
  /** Reports a previous directory that could not be removed after a committed swap. */
  readonly onStaleBackup: (backup: string, error: unknown) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function invalidRequest(field: string, reason: string): RemoteError<'skill-manager/invalid-request'> {
  return new RemoteError('skill-manager/invalid-request', `${field}: ${reason}`, { field, reason })
}

/**
 * Decode one proposed skill tree and apply its bounds without touching disk.
 * @param files - UTF-8 text content keyed by skill-relative path.
 * @param binaryFiles - base64-encoded bytes keyed by skill-relative path; a path may appear in one map only.
 * @param limits - file-count and total-byte bounds.
 * @returns the decoded tree with its normalized paths and total size.
 * @throws {RemoteError} `skill-manager/invalid-request` for an unsafe, duplicate, conflicting, or non-base64 path,
 * and `skill-manager/limit-exceeded` when a bound is exceeded.
 */
export function decodeSkillTree(
  files: Readonly<Record<string, string>>,
  binaryFiles: Readonly<Record<string, string>> | undefined,
  limits: SkillTreeLimits,
): DecodedSkillTree {
  const decoded = new Map<string, Uint8Array>()
  let totalBytes = 0
  const add = (field: string, rawPath: string, content: Uint8Array): void => {
    let path: string
    try {
      path = normalizeSkillRelativePath(rawPath)
    } catch (error) {
      throw invalidRequest(field, `unsafe path ${JSON.stringify(rawPath)}: ${messageOf(error)}`)
    }
    if (decoded.has(path)) throw invalidRequest(field, `duplicate path ${JSON.stringify(path)}`)
    decoded.set(path, content)
    totalBytes += content.byteLength
  }
  for (const [rawPath, content] of Object.entries(files)) add('files', rawPath, Buffer.from(content, 'utf8'))
  for (const [rawPath, encoded] of Object.entries(binaryFiles ?? {})) {
    const content = Buffer.from(encoded, 'base64')
    if (content.toString('base64') !== encoded) {
      throw invalidRequest('binaryFiles', `${JSON.stringify(rawPath)} is not canonical base64`)
    }
    add('binaryFiles', rawPath, content)
  }
  assertNoFileDirectoryConflict(decoded)
  if (decoded.size > limits.maxFiles) {
    throw new RemoteError('skill-manager/limit-exceeded', `proposal has ${decoded.size} files, the limit is ${limits.maxFiles}`, {
      kind: 'files', actual: decoded.size, limit: limits.maxFiles,
    })
  }
  if (totalBytes > limits.maxSkillBytes) {
    throw new RemoteError('skill-manager/limit-exceeded', `proposal has ${totalBytes} bytes, the limit is ${limits.maxSkillBytes}`, {
      kind: 'bytes', actual: totalBytes, limit: limits.maxSkillBytes,
    })
  }
  return { files: decoded, totalBytes }
}

function assertNoFileDirectoryConflict(files: ReadonlyMap<string, Uint8Array>): void {
  for (const path of files.keys()) {
    const segments = path.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join('/')
      if (files.has(ancestor)) {
        throw invalidRequest('files', `${JSON.stringify(ancestor)} is both a file and a directory`)
      }
    }
  }
}

/**
 * Write every decoded file below `dir`, creating directories with owner-only permissions.
 * @param dir - directory to create and fill.
 * @param files - decoded tree whose normalized paths become relative file paths.
 */
export async function writeSkillTree(dir: string, files: ReadonlyMap<string, Uint8Array>): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIRECTORY_MODE })
  for (const [relativePath, content] of files) {
    const target = join(dir, ...relativePath.split('/'))
    await mkdir(dirname(target), { recursive: true, mode: DIRECTORY_MODE })
    await writeFile(target, content, { mode: FILE_MODE })
  }
}

/**
 * Copy one installed skill directory into a new snapshot directory.
 * @param target - installed skill directory to retain.
 * @param snapshot - empty destination directory whose parents may not exist yet.
 */
export async function copySkillSnapshot(target: string, snapshot: string): Promise<void> {
  await mkdir(dirname(snapshot), { recursive: true, mode: DIRECTORY_MODE })
  await cp(target, snapshot, { recursive: true })
}

/**
 * Replace `target` with `staging`, keeping the previous directory until `commit`
 * succeeds. Any failure before the commit point removes the new directory and
 * restores the previous one, so `target` never keeps an uncommitted tree.
 * @param target - final skill directory.
 * @param staging - fully written sibling directory.
 * @param swap - commit step and stale-backup reporter.
 * @throws the commit or rename failure; `skill-manager/operation-failed` with reason
 * `restore-failed` when a previous directory could not be restored, leaving it at its backup path.
 */
export async function swapSkillDirectory(target: string, staging: string, swap: SkillDirectorySwap): Promise<void> {
  const backup = `${target}.bak-${randomBytes(6).toString('hex')}`
  let moved = false
  let installed = false
  try {
    if (await pathExists(target)) {
      await renameDirectory(target, backup)
      moved = true
    }
    await renameDirectory(staging, target)
    installed = true
    await swap.commit()
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    if (installed) await rm(target, { recursive: true, force: true })
    if (moved) {
      try {
        await renameDirectory(backup, target)
      } catch (restoreError) {
        throw new RemoteError(
          'skill-manager/operation-failed',
          `failed to restore ${target} from ${backup}: ${messageOf(restoreError)}`,
          { reason: 'restore-failed' },
          { cause: restoreError },
        )
      }
    }
    throw error
  }
  if (!moved) return
  try {
    await rm(backup, { recursive: true, force: true })
  } catch (error) {
    swap.onStaleBackup(backup, error)
  }
}

/**
 * Whether a path exists, without following a symlink at the final segment.
 * @param path - absolute path to probe.
 * @returns whether anything exists at the path.
 * @throws the `lstat` failure for any error other than a missing path.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Rename one directory, retrying transient Windows interference for a bounded interval. */
async function renameDirectory(from: string, to: string): Promise<void> {
  let delay = RENAME_RETRY_INITIAL_MS
  for (let retries = 0;; retries += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || code === undefined || !TRANSIENT_RENAME_CODES.has(code)) throw error
      if (retries >= RENAME_RETRY_LIMIT) throw error
    }
    await wait(delay)
    delay = Math.min(delay * 2, RENAME_RETRY_MAX_MS)
  }
}
