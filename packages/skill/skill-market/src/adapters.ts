/** Skill source adapters: the seam between one configured source kind and the files it serves. */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isBlockedSkillHost } from '@deepseek-ai/dsh-skill-audit'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { isSafeRelativePath, readArchive } from './archive.ts'
import { parseSkillFrontmatter, type SkillFrontmatter } from './frontmatter.ts'
import { assertSafeRemoteUrl, parseHttpUrl, readJson, readUrl } from './http.ts'
import type { SkillMarketEntry, SkillMarketOrigin, SkillMarketSourceConfig } from './types.ts'

/** Bounds and context one adapter read obeys. */
export interface SkillSourceOptions {
  /** Aborts the read with the service's lifetime. */
  readonly signal: AbortSignal
  /** Query text a source may search by; empty asks a source for everything it exposes. */
  readonly text: string
  /** Longest one request may take. */
  readonly timeoutMs: number
  /** Most bytes one index document may hold. */
  readonly maxIndexBytes: number
  /** Most bytes one archive response and its extracted files may hold. */
  readonly maxArchiveBytes: number
  /** Most regular files one archive may hold. */
  readonly maxArchiveFiles: number
  /** Hosts refused before a request is made. */
  readonly blockedHosts: readonly string[]
  /** Allow loopback, private, link-local, and metadata addresses; defaults to `false`. */
  readonly allowPrivateHosts?: boolean
}

/** One source's entries plus what the source could not describe. */
export interface SkillSourceListing {
  readonly entries: readonly SkillMarketEntry[]
  readonly warnings: readonly string[]
}

/** One entry's files, the entry they belong to, and the lock fields its source records. */
export interface SkillSourceTree {
  readonly entry: SkillMarketEntry
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly origin: SkillMarketOrigin
}

/** One source kind's reader; a source selects an adapter by its `kind`. */
export interface SkillSourceAdapter {
  /** Source kind this adapter answers for. */
  readonly kind: string
  /**
   * Decide whether one configured source can be read.
   * @param source - the configured source.
   * @param options - the bounds the read would obey.
   * @returns why the source is unusable, or `undefined` when it is usable.
   */
  problem(source: SkillMarketSourceConfig, options: SkillSourceOptions): string | undefined
  /**
   * List the entries one source offers.
   * @param source - the configured source.
   * @param options - the bounds the read obeys.
   * @returns the entries the source describes and what it could not describe.
   */
  list(source: SkillMarketSourceConfig, options: SkillSourceOptions): Promise<SkillSourceListing>
  /**
   * Read one entry's files.
   * @param source - the configured source.
   * @param entryId - the id of an entry this source lists.
   * @param options - the bounds the read obeys.
   * @returns the entry, its files keyed by skill-relative path, and its lock fields.
   */
  fetch(source: SkillMarketSourceConfig, entryId: string, options: SkillSourceOptions): Promise<SkillSourceTree>
}

/** One GitHub repository location. */
interface GitHubLocation {
  readonly owner: string
  readonly repo: string
  readonly ref?: string
  readonly path?: string
}

/** One owner or repository name. */
const REPOSITORY_NAME = /^[\w.-]+$/u

/** One commit reference the GitHub API resolves. */
const COMMIT = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/u) })

/** One search response of the skills.sh API. */
const SKILLS_SH_SEARCH = z.object({
  skills: z.array(z.object({
    source: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    path: z.string().optional(),
    version: z.string().optional(),
    author: z.string().optional(),
    homepage: z.string().optional(),
  })),
})

/** One index document an HTTP source serves. */
const INDEX_DOCUMENT = z.object({
  skills: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
    version: z.string().optional(),
    url: z.string().optional(),
    author: z.string().optional(),
    homepage: z.string().optional(),
    tags: z.array(z.string()).optional(),
  })),
})

/** One entry of a parsed index document. */
type IndexItem = z.infer<typeof INDEX_DOCUMENT>['skills'][number]

/** Decode one file as UTF-8 text. */
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

/** The `skill-market/invalid-source` failure of one configured source. */
function invalidSource(source: SkillMarketSourceConfig, reason: string): RemoteError<'skill-market/invalid-source'> {
  return new RemoteError('skill-market/invalid-source', `${source.id}: ${reason}`, { sourceId: source.id, reason })
}

/** The `skill-market/unknown-entry` failure of one source. */
function unknownEntry(sourceId: string, entryId: string): RemoteError<'skill-market/unknown-entry'> {
  return new RemoteError('skill-market/unknown-entry', `${sourceId} lists no entry ${entryId}`, { sourceId, entryId })
}

/** The `skill-market/invalid-index` failure of one fetched document. */
function invalidIndex(url: string, reason: string): RemoteError<'skill-market/invalid-index'> {
  return new RemoteError('skill-market/invalid-index', `${url} is not a valid index document`, { url, reason })
}

/**
 * Parse one GitHub source address.
 * @param address - `owner/repo`, `https://github.com/owner/repo`, or the same URL with `/tree/<ref>/<path>` or
 *   `/blob/<ref>/<path>`.
 * @returns the location, or `null` for any other address.
 */
export function parseGitHubAddress(address: string): GitHubLocation | null {
  const trimmed = address.trim().replace(/\/+$/u, '')
  const shorthand = /^([\w.-]+)\/([\w.-]+)$/u.exec(trimmed)
  if (shorthand !== null) return namedLocation(shorthand[1] as string, shorthand[2] as string, undefined, undefined)
  const url = parseHttpUrl(trimmed)
  if (url === null || url.hostname !== 'github.com' || url.search !== '' || url.hash !== '') return null
  if (/\/(?:tree|blob)\/(?:[^/]*\/)*\.\.(?:\/|$)/u.test(trimmed)) return null
  const [owner, repo, kind, ...rest] = url.pathname.split('/').filter(segment => segment !== '')
  if (owner === undefined || repo === undefined) return null
  if (kind === undefined) return namedLocation(owner, repo, undefined, undefined)
  if (kind !== 'tree' && kind !== 'blob') return null
  const [rawRef, ...pathSegments] = rest
  if (rawRef === undefined || rawRef === '') return null
  let ref: string
  try {
    ref = decodeURIComponent(rawRef)
  } catch (error) {
    // Reject malformed percent-encoding in GitHub references.
    void error
    return null
  }
  const path = pathSegments.join('/')
  const directory = kind === 'blob' ? path.slice(0, Math.max(0, path.lastIndexOf('/'))) : path
  if (directory !== '' && !isSafeRelativePath(directory)) return null
  return namedLocation(owner, repo, ref, directory === '' ? undefined : directory)
}

/** Whether a GitHub branch, tag, or commit reference is safe to interpolate into API and tarball URLs. */
function isSafeGitHubRef(ref: string): boolean {
  if (ref === '' || ref.startsWith('/') || ref.endsWith('/')) return false
  if (ref.includes('..') || ref.includes('\\') || ref.includes('?') || ref.includes('#')) return false
  if (/[\u0000-\u0008\u000e-\u001f\u007f\s]/u.test(ref)) return false
  return true
}

/**
 * Build one location from untrusted segments.
 * @param owner - the repository owner.
 * @param repo - the repository name.
 * @param ref - the reference, when the address names one.
 * @param path - the directory inside the repository, when the address names one.
 * @returns the location, or `null` when a name is not one a repository can carry.
 */
function namedLocation(owner: string, repo: string, ref: string | undefined, path: string | undefined): GitHubLocation | null {
  const named = (name: string): boolean => REPOSITORY_NAME.test(name) && name !== '.' && name !== '..'
  if (!named(owner) || !named(repo)) return null
  if (ref !== undefined && !isSafeGitHubRef(ref)) return null
  return { owner, repo, ...ref === undefined ? {} : { ref }, ...path === undefined ? {} : { path } }
}

/** The GitHub location one configured source names. */
function requireLocation(source: SkillMarketSourceConfig): GitHubLocation {
  const location = parseGitHubAddress(source.url)
  if (location === null) throw invalidSource(source, 'not a GitHub repository address')
  return location
}

/** Build bounded HTTP limits from adapter options. */
function httpLimits(options: SkillSourceOptions, maxBytes: number): {
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly blockedHosts: readonly string[]
  readonly allowPrivateHosts?: boolean
} {
  return {
    timeoutMs: options.timeoutMs,
    maxBytes,
    blockedHosts: options.blockedHosts,
    ...options.allowPrivateHosts === undefined ? {} : { allowPrivateHosts: options.allowPrivateHosts },
  }
}

/** Read one repository's whole tree at the location's reference. */
async function readRepository(location: GitHubLocation, options: SkillSourceOptions): Promise<Map<string, Uint8Array>> {
  const encodedRef = encodeURIComponent(location.ref ?? 'HEAD')
  const url = `https://codeload.github.com/${location.owner}/${location.repo}/tar.gz/${encodedRef}`
  const bytes = await readUrl(url, httpLimits(options, options.maxArchiveBytes), options.signal)
  return await readArchive(url, bytes, { maxFiles: options.maxArchiveFiles, maxBytes: options.maxArchiveBytes })
}

/** Resolve the commit one reference points at, or `undefined` when the API cannot be read. */
async function resolveCommit(location: GitHubLocation, options: SkillSourceOptions): Promise<string | undefined> {
  const encodedRef = encodeURIComponent(location.ref ?? 'HEAD')
  const url = `https://api.github.com/repos/${location.owner}/${location.repo}/commits/${encodedRef}`
  try {
    const { value } = await readJson(url, httpLimits(options, options.maxIndexBytes), options.signal)
    const parsed = COMMIT.safeParse(value)
    return parsed.success ? parsed.data.sha : undefined
  } catch (error) {
    if (error instanceof RemoteError && error.code === 'skill-market/blocked-host') throw error
    return undefined
  }
}

/** One repository directory's files, keyed by skill-relative path. */
function directoryFiles(repository: ReadonlyMap<string, Uint8Array>, directory: string): Map<string, Uint8Array> {
  const prefix = directory === '' ? '' : `${directory}/`
  const files = new Map<string, Uint8Array>()
  for (const [path, bytes] of repository) {
    if (!path.startsWith(prefix)) continue
    files.set(path.slice(prefix.length), bytes)
  }
  return files
}

/** The `name` and `description` of one fetched tree, which must hold a usable `SKILL.md`. */
function requireFrontmatter(sourceId: string, entryId: string, files: ReadonlyMap<string, Uint8Array>): SkillFrontmatter {
  const invalid = (reason: string): RemoteError<'skill-market/invalid-entry'> =>
    new RemoteError('skill-market/invalid-entry', `${sourceId}: ${entryId}: ${reason}`, { sourceId, entryId, reason })
  const document = files.get('SKILL.md')
  if (document === undefined) throw invalid('missing-skill-document')
  const frontmatter = parseSkillFrontmatter(decode(document))
  if (frontmatter === undefined) throw invalid('invalid-skill-document')
  return frontmatter
}

/** One entry of a GitHub repository directory, which always names the reference it was read at. */
function repositoryEntry(
  location: GitHubLocation, entryId: string, directory: string, frontmatter: SkillFrontmatter, commit: string | undefined,
): SkillMarketEntry & { readonly ref: string } {
  const ref = location.ref ?? 'HEAD'
  const sourceUrl = `https://github.com/${location.owner}/${location.repo}/tree/${ref}/${directory}`.replace(/\/$/u, '')
  return {
    id: entryId,
    name: frontmatter.name,
    description: frontmatter.description,
    tags: [],
    sourceUrl,
    ref,
    ...commit === undefined ? {} : { commit },
    ...directory === '' ? {} : { skillPath: directory },
  }
}

/** Whether one directory sits at or under the directory a source address pins. */
function withinPath(location: GitHubLocation, directory: string): boolean {
  return location.path === undefined || directory === location.path || directory.startsWith(`${location.path}/`)
}

/** The GitHub repository adapter. */
function githubAdapter(): SkillSourceAdapter {
  return {
    kind: 'github',
    problem(source) {
      return parseGitHubAddress(source.url) === null ? 'not a GitHub repository address' : undefined
    },
    async list(source, options) {
      const location = requireLocation(source)
      const repository = await readRepository(location, options)
      const entries: SkillMarketEntry[] = []
      const warnings: string[] = []
      for (const [path, bytes] of repository) {
        if (path !== 'SKILL.md' && !path.endsWith('/SKILL.md')) continue
        const directory = path.slice(0, -'SKILL.md'.length).replace(/\/$/u, '')
        if (!withinPath(location, directory)) continue
        const frontmatter = parseSkillFrontmatter(decode(bytes))
        if (frontmatter === undefined) {
          warnings.push(`${directory === '' ? '.' : directory}: SKILL.md declares no usable name and description`)
          continue
        }
        entries.push(repositoryEntry(location, directory === '' ? '.' : directory, directory, frontmatter, undefined))
      }
      return { entries, warnings }
    },
    async fetch(source, entryId, options) {
      const location = requireLocation(source)
      const directory = entryId === '.' ? '' : entryId
      if (!withinPath(location, directory) || (directory !== '' && !isSafeRelativePath(directory))) {
        throw unknownEntry(source.id, entryId)
      }
      const files = directoryFiles(await readRepository(location, options), directory)
      if (!files.has('SKILL.md')) throw unknownEntry(source.id, entryId)
      const frontmatter = requireFrontmatter(source.id, entryId, files)
      const commit = await resolveCommit(location, options)
      const entry = repositoryEntry(location, entryId, directory, frontmatter, commit)
      return {
        entry,
        files,
        origin: {
          source: `https://github.com/${location.owner}/${location.repo}`,
          sourceType: 'github',
          sourceUrl: entry.sourceUrl,
          ref: entry.ref,
          ...commit === undefined ? {} : { commit },
          ...directory === '' ? {} : { skillPath: directory },
          skillName: frontmatter.name,
          via: source.id,
        },
      }
    },
  }
}

/** Split one skills.sh entry id into its repository and the directory it holds. */
function skillAddress(entryId: string): { readonly location: GitHubLocation; readonly directory: string } | null {
  const [owner, repo, ...rest] = entryId.split('/').filter(segment => segment !== '')
  if (owner === undefined || repo === undefined) return null
  const location = namedLocation(owner, repo, undefined, undefined)
  const directory = rest.join('/')
  if (location === null || (directory !== '' && !isSafeRelativePath(directory))) return null
  return { location, directory }
}

/** The skills.sh search adapter, whose entries are GitHub repository directories. */
function skillsShAdapter(): SkillSourceAdapter {
  return {
    kind: 'skills-sh',
    problem(source, options) {
      const base = parseHttpUrl(source.url)
      if (base === null) return 'not an absolute http(s) URL'
      return isBlockedSkillHost(base.href, options.blockedHosts) ? `${base.hostname} is a blocked skill host` : undefined
    },
    async list(source, options) {
      const base = parseHttpUrl(source.url)
      if (base === null) throw invalidSource(source, 'not an absolute http(s) URL')
      const url = new URL('/api/search', base.origin)
      url.searchParams.set('q', options.text)
      url.searchParams.set('limit', '100')
      const { value } = await readJson(url.href, httpLimits(options, options.maxIndexBytes), options.signal)
      const parsed = SKILLS_SH_SEARCH.safeParse(value)
      if (!parsed.success) throw invalidIndex(url.href, 'unexpected-shape')
      const entries: SkillMarketEntry[] = []
      const warnings: string[] = []
      for (const item of parsed.data.skills) {
        const address = skillAddress(item.path === undefined ? item.source : `${item.source}/${item.path}`)
        if (address === null) {
          warnings.push(`${item.source}: not a repository directory`)
          continue
        }
        const id = address.directory === '' ? item.source : `${item.source}/${address.directory}`
        const directoryName = address.directory.split('/').filter(segment => segment !== '').at(-1)
        entries.push({
          id,
          name: item.name ?? directoryName ?? item.source,
          tags: [],
          sourceUrl: `https://github.com/${address.location.owner}/${address.location.repo}/tree/HEAD/${address.directory}`.replace(/\/$/u, ''),
          ...item.description === undefined ? {} : { description: item.description },
          ...item.author === undefined ? {} : { author: item.author },
          ...item.version === undefined ? {} : { version: item.version },
          ...item.homepage === undefined ? {} : { homepage: item.homepage },
          ...address.directory === '' ? {} : { skillPath: address.directory },
        })
      }
      return { entries, warnings }
    },
    async fetch(source, entryId, options) {
      const address = skillAddress(entryId)
      if (address === null) throw unknownEntry(source.id, entryId)
      const files = directoryFiles(await readRepository(address.location, options), address.directory)
      if (!files.has('SKILL.md')) throw unknownEntry(source.id, entryId)
      const frontmatter = requireFrontmatter(source.id, entryId, files)
      const commit = await resolveCommit(address.location, options)
      const entry = repositoryEntry(address.location, entryId, address.directory, frontmatter, commit)
      return {
        entry,
        files,
        origin: {
          source: `https://github.com/${address.location.owner}/${address.location.repo}`,
          sourceType: 'github',
          sourceUrl: entry.sourceUrl,
          ref: entry.ref,
          ...commit === undefined ? {} : { commit },
          ...address.directory === '' ? {} : { skillPath: address.directory },
          skillName: frontmatter.name,
          via: source.id,
        },
      }
    },
  }
}

/** One index document a source serves: where it came from, its digest, and its entries. */
interface IndexDocument {
  readonly url: URL
  readonly digest: string
  readonly skills: readonly IndexItem[]
}

/** The tarball one index entry serves, or `null` when the entry names no usable URL. */
function tarballUrl(item: IndexItem, index: URL, kind: 'well-known' | 'dsh-index'): string | null {
  if (item.url !== undefined) return parseHttpUrl(item.url)?.href ?? null
  if (kind === 'well-known') return new URL(`/.well-known/skills/${encodeURIComponent(item.name)}.tar.gz`, index.origin).href
  return null
}

/** The adapter of one index-document source kind. */
function indexAdapter(kind: 'well-known' | 'dsh-index'): SkillSourceAdapter {
  const indexUrl = (source: SkillMarketSourceConfig): URL | null => {
    const base = parseHttpUrl(source.url)
    if (base === null) return null
    // A well-known source is addressed by its origin or by that origin's index; both read the same document.
    return kind === 'well-known' ? new URL('/.well-known/skills', base.origin) : base
  }
  const readIndex = async (source: SkillMarketSourceConfig, options: SkillSourceOptions): Promise<IndexDocument> => {
    const url = indexUrl(source)
    if (url === null) throw invalidSource(source, 'not an absolute http(s) URL')
    const { bytes, value } = await readJson(url.href, httpLimits(options, options.maxIndexBytes), options.signal)
    const parsed = INDEX_DOCUMENT.safeParse(value)
    if (!parsed.success) throw invalidIndex(url.href, 'unexpected-shape')
    return { url, digest: createHash('sha256').update(bytes).digest('hex'), skills: parsed.data.skills }
  }
  return {
    kind,
    problem(source, options) {
      const url = indexUrl(source)
      if (url === null) return 'not an absolute http(s) URL'
      return isBlockedSkillHost(url.href, options.blockedHosts) ? `${url.hostname} is a blocked skill host` : undefined
    },
    async list(source, options) {
      const index = await readIndex(source, options)
      const entries: SkillMarketEntry[] = []
      const warnings: string[] = []
      for (const item of index.skills) {
        const tarball = tarballUrl(item, index.url, kind)
        if (tarball === null) {
          warnings.push(`${item.name}: no tarball URL`)
          continue
        }
        try {
          assertSafeRemoteUrl(tarball, httpLimits(options, options.maxArchiveBytes))
        } catch (error) {
          const blocked = error as RemoteError<'skill-market/blocked-host'>
          warnings.push(`${item.name}: ${blocked.details.host} is a blocked skill host`)
          continue
        }
        entries.push({
          id: item.name,
          name: item.name,
          tags: item.tags ?? [],
          sourceUrl: tarball,
          ...item.description === undefined ? {} : { description: item.description },
          ...item.author === undefined ? {} : { author: item.author },
          ...item.version === undefined ? {} : { version: item.version },
          ...item.homepage === undefined ? {} : { homepage: item.homepage },
        })
      }
      return { entries, warnings }
    },
    async fetch(source, entryId, options) {
      const index = await readIndex(source, options)
      const item = index.skills.find(candidate => candidate.name === entryId)
      const tarball = item === undefined ? null : tarballUrl(item, index.url, kind)
      if (item === undefined || tarball === null) throw unknownEntry(source.id, entryId)
      const bytes = await readUrl(tarball, httpLimits(options, options.maxArchiveBytes), options.signal)
      const files = await readArchive(tarball, bytes, { maxFiles: options.maxArchiveFiles, maxBytes: options.maxArchiveBytes })
      const frontmatter = requireFrontmatter(source.id, entryId, files)
      return {
        entry: {
          id: entryId,
          name: frontmatter.name,
          description: frontmatter.description,
          tags: item.tags ?? [],
          sourceUrl: tarball,
          ...item.author === undefined ? {} : { author: item.author },
          ...item.version === undefined ? {} : { version: item.version },
          ...item.homepage === undefined ? {} : { homepage: item.homepage },
        },
        files,
        origin: {
          source: index.url.href,
          sourceType: kind,
          sourceUrl: tarball,
          skillName: frontmatter.name,
          ...item.version === undefined ? {} : { version: item.version },
          ...kind === 'well-known' ? { wellKnownDigest: index.digest } : {},
          via: source.id,
        },
      }
    },
  }
}

/**
 * Build the adapters the market registers at construction.
 * @returns one adapter per built-in source kind.
 */
export function builtInAdapters(): readonly SkillSourceAdapter[] {
  return [githubAdapter(), skillsShAdapter(), indexAdapter('well-known'), indexAdapter('dsh-index')]
}
