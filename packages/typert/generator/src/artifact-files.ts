/**
 * Typert artifact writes and completion records shared by bundle-free and bundler generation.
 * Output paths stay package-local; workspace consumers verify one completed generation.
 * @module @deepseek-ai/dsh-typert-generator/artifact-files
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { WorkspaceEmitResult } from './workspace.ts'
import { locateWorkspaceRoot } from './workspace-root.ts'

const REMOTE_CLIENT_FILES = [
  'typert.remote-client.js',
  'typert.remote-client.d.ts',
  'typert.remote-client.d.ts.map',
] as const
const ARTIFACT_FILE = /^typert\.(?:(?:host|client)\.(?:js|d\.ts)|remote-client\.(?:js|d\.ts|d\.ts\.map))$/
const RECORD_FILE = 'typert-artifacts.json'
const LOCK_FILE = 'typert-artifacts.lock'

interface ArtifactFile {
  readonly path: string
  /** Null records an obsolete artifact that must remain absent. */
  readonly sha256: string | null
}

interface ArtifactRecord {
  readonly version: 1
  readonly generation: string
  readonly files: readonly ArtifactFile[]
}

/** A Typert write, completion-record, or artifact-consistency failure. */
export class TypertArtifactError extends Error {
  override name = 'TypertArtifactError'

  /**
   * @param root - workspace or standalone package owning the build state.
   * @param operation - operation that could not establish a usable generation.
   * @param problem - failure and the state the caller must stop consuming.
   * @param cause - original filesystem or parsing failure, when one exists.
   */
  constructor(readonly root: string, readonly operation: 'lock' | 'read' | 'verify', problem: string, cause?: unknown) {
    super(`typert-artifacts: ${problem} (${root})`, cause === undefined ? undefined : { cause })
  }
}

/**
 * Write all selected faces of one package and remove obsolete Remote artifacts.
 * An enclosing workspace's completion record is invalidated before any output changes;
 * a package-only write never certifies a complete workspace. Standalone packages use
 * their own `.dsh-build` for the same writer exclusion. Ordinary failures release the
 * lock; a terminated process leaves it for explicit build-state cleanup.
 * @param packageDir - absolute package root, with or without an enclosing workspace.
 * @param artifacts - artifacts of that package only.
 * @throws If another writer holds the lock or an output cannot be written or removed.
 */
export function writePackageArtifacts(packageDir: string, artifacts: readonly WorkspaceEmitResult[]): void {
  const root = locateWorkspaceRoot(packageDir) ?? resolve(packageDir)
  withWriteLock(root, () => { writeFiles(packageFiles(packageDir, artifacts)) })
}

/**
 * Write every artifact of one workspace generation, then publish a completion record.
 * The prior record is removed before any artifact changes. Subsequent write or cleanup
 * failures leave no completed generation, even when some output files were replaced. The
 * completion record is renamed only after all expected bytes and removals are verified;
 * file changes across package directories are not an atomic filesystem transaction.
 * @param root - workspace root that each artifact's `packageRoot` is relative to.
 * @param artifacts - complete artifact set returned by one workspace generation pass.
 * @throws If another writer holds the lock, an artifact write fails, or verification fails.
 */
export function writeWorkspaceArtifacts(root: string, artifacts: readonly WorkspaceEmitResult[]): void {
  withWriteLock(root, () => {
    const packages = new Map<string, WorkspaceEmitResult[]>()
    for (const artifact of artifacts) {
      const selected = packages.get(artifact.packageRoot)
      if (selected === undefined) packages.set(artifact.packageRoot, [artifact])
      else selected.push(artifact)
    }
    const files = new Map<string, string | null>()
    for (const [packageRoot, selected] of packages) {
      for (const [path, content] of packageFiles(join(root, packageRoot), selected)) files.set(path, content)
    }
    const record: ArtifactRecord = {
      version: 1,
      generation: randomUUID(),
      files: [...files].map(([path, content]) => ({
        path: relative(root, path).split(sep).join('/'),
        sha256: content === null ? null : digest(content),
      })).sort((left, right) => left.path.localeCompare(right.path)),
    }
    writeFiles(files)
    verifyFiles(root, record)
    const target = statePath(root, RECORD_FILE)
    const pending = `${target}.pending`
    writeFileSync(pending, `${JSON.stringify(record, null, 2)}\n`)
    renameSync(pending, target)
  })
}

/**
 * Check every file and required absence against the last completed workspace generation.
 * Call before and after a consumer, passing the first result to the second call: a
 * concurrent generation must make that consumer fail even when it rewrites identical
 * bytes. Parallel readers need no lock. This checks generated output consistency, not
 * whether current source declarations have changed since generation.
 * @param root - workspace root whose completed artifacts the consumer uses.
 * @param expectedGeneration - when present, require this exact generation; omission accepts the last completed one.
 * @returns the verified generation identifier.
 * @throws If a writer is active, the record is absent or invalid, an output differs, or the generation changed.
 */
export function assertWorkspaceArtifacts(root: string, expectedGeneration?: string): string {
  assertUnlocked(root)
  const source = readRecord(root)
  const record = parseRecord(root, source)
  if (expectedGeneration !== undefined && record.generation !== expectedGeneration) {
    throw new TypertArtifactError(root, 'verify', 'generation changed while artifacts were being consumed; rerun the consumer')
  }
  verifyFiles(root, record)
  assertUnlocked(root)
  if (readRecord(root) !== source) {
    throw new TypertArtifactError(root, 'verify', 'completion record changed during verification; rerun the consumer')
  }
  return record.generation
}

function packageFiles(packageDir: string, artifacts: readonly WorkspaceEmitResult[]): Map<string, string | null> {
  const output = join(packageDir, 'lib')
  const files = new Map<string, string | null>()
  let emittedRemote = false
  for (const artifact of artifacts) {
    files.set(join(output, `typert.${artifact.face}.js`), artifact.js)
    files.set(join(output, `typert.${artifact.face}.d.ts`), artifact.dts)
    if (artifact.remote !== undefined) {
      emittedRemote = true
      files.set(join(output, REMOTE_CLIENT_FILES[0]), artifact.remote.js)
      files.set(join(output, REMOTE_CLIENT_FILES[1]), artifact.remote.dts)
      files.set(join(output, REMOTE_CLIENT_FILES[2]), artifact.remote.dtsMap)
    }
  }
  if (!emittedRemote && artifacts.some(artifact => artifact.face === 'host')) {
    for (const file of REMOTE_CLIENT_FILES) files.set(join(output, file), null)
  }
  return files
}

function writeFiles(files: ReadonlyMap<string, string | null>): void {
  for (const [path, content] of files) {
    if (content === null) rmSync(path, { force: true })
    else {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
  }
}

function withWriteLock(root: string, write: () => void): void {
  const lock = statePath(root, LOCK_FILE)
  mkdirSync(dirname(lock), { recursive: true })
  try {
    writeFileSync(lock, `${String(process.pid)}\n`, { flag: 'wx' })
  } catch (cause) {
    throw new TypertArtifactError(root, 'lock', `cannot acquire ${lock}; finish the active writer or clean abandoned build state before regenerating`, cause)
  }
  let failure: { readonly error: unknown } | undefined
  try {
    rmSync(statePath(root, RECORD_FILE), { force: true })
    write()
  } catch (error) {
    failure = { error }
  }
  try {
    rmSync(lock)
  } catch (error) {
    if (failure !== undefined) throw new AggregateError([failure.error, error], 'Typert generation failed and its write lock could not be released')
    throw error
  }
  if (failure !== undefined) throw failure.error
}

function statePath(root: string, file: string): string {
  return join(root, '.dsh-build', file)
}

function assertUnlocked(root: string): void {
  if (existsSync(statePath(root, LOCK_FILE))) {
    throw new TypertArtifactError(root, 'lock', 'a writer is active or was interrupted; finish it or clean abandoned build state before regenerating')
  }
}

function readRecord(root: string): string {
  try {
    return readFileSync(statePath(root, RECORD_FILE), 'utf8')
  } catch (cause) {
    throw new TypertArtifactError(root, 'read', 'no readable completed generation; regenerate the complete workspace before consuming artifacts', cause)
  }
}

function parseRecord(root: string, source: string): ArtifactRecord {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch (cause) {
    throw new TypertArtifactError(root, 'read', 'invalid completion record; regenerate the complete workspace', cause)
  }
  if (!isRecord(value) || value.version !== 1 || typeof value.generation !== 'string' || value.generation.length === 0
    || !Array.isArray(value.files)) {
    throw new TypertArtifactError(root, 'read', 'invalid completion record; regenerate the complete workspace')
  }
  const files: ArtifactFile[] = []
  const paths = new Set<string>()
  for (const entry of value.files) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || !artifactPath(entry.path)
      || paths.has(entry.path)
      || (entry.sha256 !== null && (typeof entry.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(entry.sha256)))) {
      throw new TypertArtifactError(root, 'read', 'invalid artifact entry in completion record; regenerate the complete workspace')
    }
    paths.add(entry.path)
    files.push({ path: entry.path, sha256: entry.sha256 })
  }
  return { version: 1, generation: value.generation, files }
}

function artifactPath(path: string): boolean {
  if (path.includes('\\') || path.includes('\0')) return false
  const parts = path.split('/')
  const file = parts.at(-1)
  return parts.every(part => part !== '' && part !== '.' && part !== '..' && !part.includes(':'))
    && parts.at(-2) === 'lib' && file !== undefined && ARTIFACT_FILE.test(file)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function verifyFiles(root: string, record: ArtifactRecord): void {
  for (const file of record.files) {
    const path = join(root, file.path)
    if (file.sha256 === null) {
      if (existsSync(path)) throw new TypertArtifactError(root, 'verify', `obsolete artifact remains: ${file.path}; regenerate the complete workspace`)
      continue
    }
    let content: Buffer
    try {
      content = readFileSync(path)
    } catch (cause) {
      throw new TypertArtifactError(root, 'verify', `cannot read ${file.path}; regenerate the complete workspace`, cause)
    }
    if (digest(content) !== file.sha256) {
      throw new TypertArtifactError(root, 'verify', `artifact differs from its completed generation: ${file.path}; regenerate the complete workspace`)
    }
  }
}

function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}
