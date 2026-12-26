/** Bounded, privacy-aware hotword sanitization and local workspace vocabulary extraction. */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** Maximum number of hotwords forwarded to a speech provider per request. */
export const MAX_HOTWORDS = 24

/** Maximum length in UTF-16 code units of a single hotword entry. */
export const MAX_HOTWORD_LENGTH = 48

const DEFAULT_CACHE_TTL_MS = 60_000
const MAX_DIRECTORY_ENTRIES = 16
const MAX_CACHE_ENTRIES = 64
const STRIP_CHARS = /[,;，；\u0000-\u001f\u007f<>[\]]+/g
const WHITESPACE = /\s+/g

interface CacheEntry {
  readonly expiresAt: number
  readonly terms: readonly string[]
}

const workspaceCache = new Map<string, CacheEntry>()

/** Options controlling workspace hotword extraction caching. */
export interface WorkspaceHotwordOptions {
  /** Time-to-live for per-workspace extracted entries in milliseconds (default 60s). */
  readonly ttlMs?: number
  /** Clock function returning the current epoch time in milliseconds. */
  readonly now?: () => number
}

function stripScope(packageName: string): string | undefined {
  if (packageName.startsWith('@types/')) return undefined
  const slash = packageName.indexOf('/')
  return packageName.startsWith('@') && slash !== -1 ? packageName.slice(slash + 1) : packageName
}

function cleanTerm(raw: string): string | undefined {
  const stripped = raw.replace(STRIP_CHARS, ' ').replace(WHITESPACE, ' ').trim()
  const bounded = stripped.length > MAX_HOTWORD_LENGTH ? stripped.slice(0, MAX_HOTWORD_LENGTH).trim() : stripped
  if (bounded.length === 0) return undefined
  if (bounded.length === 1 && bounded.charCodeAt(0) < 128) return undefined
  return bounded
}

/**
 * Normalize, filter, deduplicate, and cap a list of candidate hotwords.
 * @param terms - raw hotword candidates, or undefined when none were supplied.
 * @param limit - maximum entries to return (defaults to {@link MAX_HOTWORDS}).
 * @returns sanitized unique hotwords preserving the first seen casing.
 */
export function sanitizeHotwords(terms: readonly string[] | undefined, limit: number = MAX_HOTWORDS): string[] {
  if (!terms || limit <= 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const term of terms) {
    const cleaned = cleanTerm(term)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(cleaned)
    if (result.length >= limit) break
  }
  return result
}

async function readDirectoryNames(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    const names: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      names.push(entry.name)
      if (names.length >= MAX_DIRECTORY_ENTRIES) break
    }
    return names
  } catch (_err) {
    // Missing or unreadable subdirectories must never fail speech transcription.
    return []
  }
}

async function readPackageTerms(rootPath: string): Promise<string[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path.join(rootPath, 'package.json'), 'utf8'))
  } catch (_err) {
    // Workspaces without a readable or valid package.json still contribute directory names.
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const manifest = parsed as {
    readonly name?: unknown
    readonly dependencies?: unknown
    readonly devDependencies?: unknown
    readonly peerDependencies?: unknown
  }
  const terms: string[] = []
  if (typeof manifest.name === 'string') {
    const shortName = stripScope(manifest.name)
    if (shortName) terms.push(shortName)
  }
  for (const section of [manifest.dependencies, manifest.peerDependencies, manifest.devDependencies]) {
    if (!section || typeof section !== 'object') continue
    for (const depName of Object.keys(section)) {
      const shortName = stripScope(depName)
      if (shortName) terms.push(shortName)
    }
  }
  return terms
}

async function extractOneWorkspace(rootPath: string): Promise<string[]> {
  const [packageTerms, packageDirs, srcDirs] = await Promise.all([
    readPackageTerms(rootPath),
    readDirectoryNames(path.join(rootPath, 'packages')),
    readDirectoryNames(path.join(rootPath, 'src')),
  ])
  return sanitizeHotwords([path.basename(rootPath), ...packageTerms, ...packageDirs, ...srcDirs])
}

/**
 * Extract bounded vocabulary terms from local workspace directories with TTL caching.
 * @param workspacePaths - absolute paths of local workspaces registered on the Host.
 * @param options - optional cache TTL and clock overrides.
 * @returns sanitized unique workspace hotwords capped at {@link MAX_HOTWORDS}.
 */
export async function extractWorkspaceHotwords(
  workspacePaths: readonly string[],
  options: WorkspaceHotwordOptions = {},
): Promise<string[]> {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS
  const now = options.now ?? Date.now
  const currentTime = now()
  const collected: string[] = []
  for (const workspacePath of workspacePaths) {
    const cached = workspaceCache.get(workspacePath)
    if (cached && currentTime < cached.expiresAt) {
      collected.push(...cached.terms)
      continue
    }
    const terms = await extractOneWorkspace(workspacePath)
    if (workspaceCache.size >= MAX_CACHE_ENTRIES && !workspaceCache.has(workspacePath)) {
      const oldest = workspaceCache.keys().next().value
      /* v8 ignore next -- Map has size >= MAX_CACHE_ENTRIES so keys().next().value is always defined. */
      if (oldest !== undefined) workspaceCache.delete(oldest)
    }
    workspaceCache.set(workspacePath, { expiresAt: currentTime + ttlMs, terms })
    collected.push(...terms)
  }
  return sanitizeHotwords(collected)
}

/**
 * Merge explicit caller hotwords ahead of workspace vocabulary within {@link MAX_HOTWORDS}.
 * @param explicit - caller-supplied hotwords, given priority.
 * @param workspace - locally extracted workspace terms.
 * @returns deduplicated sanitized hotwords.
 */
export function mergeHotwords(explicit: readonly string[] | undefined, workspace: readonly string[]): string[] {
  return sanitizeHotwords([...(explicit ?? []), ...workspace], MAX_HOTWORDS)
}
