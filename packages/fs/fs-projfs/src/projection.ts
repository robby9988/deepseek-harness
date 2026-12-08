/** Immutable resource tree and bounded, synchronous ProjFS callback state. */
import { createHash } from 'node:crypto'
import { ProjfsError } from './error.ts'

/** One deployment-supplied UTF-8 resource; paths are relative to the projection root. */
export interface ProjectedResource {
  /** Relative Windows-safe virtual path using forward slashes, such as reference/start.md. */
  path: string
  /** Immutable UTF-8 text copied at mount time; never interpreted as instructions. */
  content: string
}

/** Memory, namespace and active enumeration limits for one immutable projection. */
export interface ProjectionLimits {
  /** Maximum bytes in one UTF-8 file. */
  maxFileBytes: number
  /** Maximum combined UTF-8 resource bytes retained in memory. */
  maxTotalBytes: number
  /** Maximum files and implicit directories, excluding the mount root. */
  maxEntries: number
  /** Maximum concurrent directory enumerations. */
  maxEnumerations: number
}

/** An immutable entry passed only to the native adapter. */
export interface ProjectedEntry {
  /** Relative path with Windows separators; the root entry uses an empty string. */
  path: string
  /** Last path component. */
  name: string
  /** True for an implicit directory. */
  directory: boolean
  /** Frozen snapshot bytes, omitted for a directory. */
  bytes?: Buffer
  /** SHA-256 identity for placeholder version validation. */
  digest: Buffer
}

/** Callback statuses accepted by ProjFS. */
export const PROJFS_RESULT = {
  ok: 0, notFound: 0x80070002 | 0, denied: 0x80070005 | 0,
  invalid: 0x80070057 | 0, outOfMemory: 0x8007000e | 0, bufferFull: 0x8007007a | 0,
} as const

/** Native directory comparison and matching use ProjFS's Windows collation rules. */
export interface ProjectionNames {
  /** Compare path/name spellings using PrjFileNameCompare. */
  compare(left: string, right: string): number
  /** Apply a native directory search expression using PrjFileNameMatch. */
  matches(name: string, pattern: string): boolean
}

/** Synchronous callbacks consume only immutable memory; the adapter owns native buffers. */
export interface ProjectionCallbacks {
  /** Start a bounded enumeration session for an existing directory. */
  start(path: string, id: string): number
  /** Release an enumeration session. */
  end(id: string): number
  /** Fill a page, retaining its position when the native buffer fills. */
  enumerate(path: string, id: string, pattern: string | null, flags: number, fill: (entry: ProjectedEntry) => number): number
  /** Publish metadata for an existing resource or directory. */
  placeholder(path: string, publish: (entry: ProjectedEntry) => number): number
  /** Hydrate an entire bounded file with matching placeholder identity. */
  data(path: string, offset: bigint, length: number, version: Buffer | undefined, write: (bytes: Buffer) => number): number
  /** Test whether a path exists without materializing it. */
  query(path: string): number
  /** Deny destructive operations on projected entries while the provider is active. */
  notify(kind: number): number
  /** Reject further callbacks and release enumeration state during shutdown. */
  close(): void
}

function validPath(path: string, allowRoot = false): boolean {
  if (allowRoot && path === '') return true
  if (path.length > 2048 || path === '' || /[\u0000-\u001f<>:"|?*]/.test(path)) return false
  return path.split(/[\\/]/).every(part => part.length > 0 && part.length <= 255 && part !== '.' && part !== '..'
    && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
}

/**
 * Copy and validate a bounded resource snapshot and construct its callback state machine.
 * @param resources - deployment-owned resources; mutation after creation cannot change mounted bytes.
 * @param limits - validated memory and active enumeration limits.
 * @param names - native collation and wildcard behavior.
 * @returns callback implementations that perform no filesystem reads and no backing-store writes.
 */
export function createProjection(resources: readonly ProjectedResource[], limits: ProjectionLimits,
  names: ProjectionNames): ProjectionCallbacks {
  const root: ProjectedEntry = { path: '', name: '', directory: true, digest: createHash('sha256').update('').digest() }
  const entries: ProjectedEntry[] = [root]
  const map = new Map<string, ProjectedEntry>([['', root]])
  let total = 0
  if (resources.length > limits.maxEntries) throw new ProjfsError('ProjFS resource count exceeds maxEntries', 'PROJFS_CONFIGURATION')
  for (const resource of resources) {
    if (!validPath(resource.path) || resource.path.includes('\\')) throw new ProjfsError('ProjFS resource paths must be safe relative paths with forward slashes', 'PROJFS_CONFIGURATION')
    const length = Buffer.byteLength(resource.content, 'utf8')
    total += length
    if (length > limits.maxFileBytes || total > limits.maxTotalBytes) throw new ProjfsError('ProjFS resource bytes exceed configured limits', 'PROJFS_CONFIGURATION')
    const bytes = Buffer.from(resource.content, 'utf8')
    const parts = resource.path.split('/')
    for (const [index, part] of parts.entries()) {
      const path = parts.slice(0, index + 1).join('\\')
      const key = path.toLowerCase()
      const directory = index < parts.length - 1
      const existing = map.get(key)
      if (existing !== undefined) {
        if (!directory || !existing.directory || existing.path !== path) throw new ProjfsError('ProjFS resource paths conflict or differ only in case', 'PROJFS_CONFIGURATION')
        continue
      }
      if (entries.length > limits.maxEntries) throw new ProjfsError('ProjFS files and directories exceed maxEntries', 'PROJFS_CONFIGURATION')
      const entry: ProjectedEntry = { path, name: part, directory,
        digest: createHash('sha256').update(directory ? path : bytes).digest(), ...directory ? {} : { bytes } }
      entries.push(entry)
      map.set(key, entry)
    }
  }
  entries.sort((a, b) => names.compare(a.path, b.path))
  let previous: ProjectedEntry | undefined
  for (const entry of entries) {
    if (previous !== undefined && names.compare(previous.path, entry.path) === 0) throw new ProjfsError('ProjFS resource paths collide under native Windows collation', 'PROJFS_CONFIGURATION')
    previous = entry
  }
  const find = (path: string): ProjectedEntry | undefined => {
    if (!validPath(path, true)) return undefined
    const normalized = path.replaceAll('/', '\\')
    return map.get(normalized.toLowerCase()) ?? entries.find(entry => names.compare(entry.path, normalized) === 0)
  }
  const childrenByPath = new Map<string, ProjectedEntry[]>()
  for (const entry of entries) {
    if (entry.path === '') continue
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('\\')))
    const children = childrenByPath.get(parent) ?? []
    children.push(entry)
    childrenByPath.set(parent, children)
  }
  for (const children of childrenByPath.values()) children.sort((a, b) => names.compare(a.name, b.name))
  const enumerations = new Map<string, {
    path: string
    children: readonly ProjectedEntry[]
    position: number
    captured: boolean
    pattern: string | null
  }>()
  let closed = false
  return {
    start(path, id) {
      if (closed) return PROJFS_RESULT.denied
      const parent = find(path)
      if (parent === undefined || !parent.directory) return PROJFS_RESULT.notFound
      if (enumerations.has(id)) return PROJFS_RESULT.invalid
      if (enumerations.size >= limits.maxEnumerations) return PROJFS_RESULT.outOfMemory
      const children = childrenByPath.get(parent.path) ?? []
      enumerations.set(id, { path: parent.path, children, position: 0, captured: false, pattern: null })
      return PROJFS_RESULT.ok
    },
    end(id) { enumerations.delete(id); return PROJFS_RESULT.ok },
    enumerate(path, id, pattern, flags, fill) {
      if (closed) return PROJFS_RESULT.denied
      const state = enumerations.get(id)
      if (state === undefined || names.compare(state.path, path.replaceAll('/', '\\')) !== 0) return PROJFS_RESULT.invalid
      if (!state.captured || (flags & 1) !== 0) {
        state.captured = true; state.pattern = pattern; state.position = 0
      }
      let filled = false
      while (state.position < state.children.length) {
        const entry = state.children[state.position]
        if (entry === undefined) break
        if (state.pattern !== null && !names.matches(entry.name, state.pattern)) { state.position++; continue }
        const status = fill(entry)
        if (status === PROJFS_RESULT.bufferFull) return filled ? PROJFS_RESULT.ok : status
        if (status !== PROJFS_RESULT.ok) return status
        state.position++; filled = true
        if ((flags & 2) !== 0) break
      }
      return PROJFS_RESULT.ok
    },
    placeholder(path, publish) {
      if (closed) return PROJFS_RESULT.denied
      const entry = find(path)
      return entry === undefined ? PROJFS_RESULT.notFound : publish(entry)
    },
    data(path, offset, length, version, write) {
      if (closed) return PROJFS_RESULT.denied
      const entry = find(path)
      if (entry?.bytes === undefined || (version !== undefined && !version.equals(entry.digest))) return PROJFS_RESULT.notFound
      if (offset < 0n || offset > BigInt(entry.bytes.length) || !Number.isSafeInteger(length) || length < 0) return PROJFS_RESULT.invalid
      return entry.bytes.length === 0 ? PROJFS_RESULT.ok : write(entry.bytes)
    },
    query(path) { return closed ? PROJFS_RESULT.denied : find(path) === undefined ? PROJFS_RESULT.notFound : PROJFS_RESULT.ok },
    notify(kind) { return closed || (kind & 0x1070) !== 0 ? PROJFS_RESULT.denied : PROJFS_RESULT.ok },
    close() { closed = true; enumerations.clear() },
  }
}
