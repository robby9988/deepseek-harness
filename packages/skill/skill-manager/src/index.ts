/**
 * Host skill lifecycle manager: scoped installs of whole skill trees, retained
 * rollback copies, policy toggles, and live integrity verification.
 *
 * Every public method is a Typert `@Remote` method of the `skillManager`
 * namespace. Durable data lives in `<dshHome>/skills`, `<workspace>/.dsh/skills`,
 * and `<stateDir>/state.json`; session-scoped skills stay in memory only.
 * @module @deepseek-ai/dsh-skill-manager
 */

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshCachePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  auditSkillTree, computeSkillFolderHash, detectSkillPackGuides, isBinaryBytes, normalizeSkillRelativePath,
  parseSkillsLock, readSkillDirectory, stringifySkillsLock,
  type SkillAuditReport, type SkillLockEntry, type SkillsLockFile, type SkillTreeInput,
} from '@deepseek-ai/dsh-skill-audit'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { isSkillName, type SkillPolicyDecision, type SkillSummary } from '@deepseek-ai/dsh-skill'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import { parseSkillDocument, type SkillDocument } from './frontmatter.ts'
import {
  aggregateSkillUsage, buildGovernanceRecommendations, computeCatalogBudget,
  detectDescriptionOverlaps, pruneSessionUsage, type GovernanceSkillCandidate,
} from './governance.ts'
import {
  externalPolicyKey, readSkillManagerState, skillStateKey, stringifySkillManagerState,
  type ExternalSkillPolicyRecord, type ManagedSkillRecord, type SkillManagerState,
} from './state.ts'
import {
  copySkillSnapshot, decodeSkillTree, pathExists, swapSkillDirectory, writeSkillTree,
  type DecodedSkillTree, type SkillTreeLimits,
} from './tree.ts'
import { skillUsageProjectionDefinition, type SkillUsageProjectionState } from './usage-projection.ts'
import type {
  ExternalSkillAuditRequest, ExternalSkillEntry, ExternalSkillPolicyRequest, InstalledSkillAuditResult,
  InstalledSkillEntry, ManagedSkillListRequest, SkillAuditSummary, SkillDiffRequest, SkillFileDiff,
  SkillFilePreview, SkillFilePreviewRequest, SkillGovernanceReport, SkillGovernanceRequest,
  SkillInstallFilesRequest, SkillInstallResult, SkillInventorySnapshot, SkillLocationRequest,
  SkillPolicyRequest, SkillRollbackRequest, SkillRollbackResult, SkillScope, SkillSnapshotSummary,
  SkillUninstallRequest,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Managed skill lifecycle: scoped installs, retained rollback copies, policy, and integrity checks. */
    skillManager: SkillManager
  }
}

/** Permission bits of directories the manager creates for user-owned skill data. */
const DIRECTORY_MODE = 0o700
/** Permission bits of files the manager writes for user-owned skill data. */
const FILE_MODE = 0o600
/** Lock file that records origin metadata and integrity hashes of one scope's skills. */
const LOCK_FILE_NAME = 'skills-lock.json'
/** Directory of one scope that holds retained pre-replacement copies. */
const SNAPSHOTS_DIRECTORY = 'snapshots'
/** Sibling prefix of a fully written tree that is not yet installed. */
const STAGING_PREFIX = '.staging-'
/** Skill document every managed tree must contain. */
const SKILL_DOCUMENT = 'SKILL.md'
/** Name of the policy this service contributes to the skill registry. */
const POLICY_NAME = 'skill-manager'
/** Provider label of session-scoped skills registered by this service. */
const SESSION_PROVIDER = 'skill-manager'
/** Source label of session-scoped skills; they have no directory on disk. */
const SESSION_SOURCE = 'session'

/** Configuration of the skill manager service. */
export interface Config {
  /** DSH home override; omission resolves `DSH_HOME` or `~/.dsh`. */
  readonly dshHome?: string
  /** Absolute directory of the durable sidecar state; omission uses `<dshHome>/cache/skill-manager`. */
  readonly stateDir?: string
  /** Largest accepted skill tree in bytes. */
  readonly maxSkillBytes: number
  /** Largest accepted file count of one skill tree. */
  readonly maxFiles: number
  /** Retained pre-replacement copies per skill. */
  readonly maxSnapshotsPerSkill: number
  /** Largest text file rendered by previews and diffs. */
  readonly maxPreviewFileBytes: number
  /** Target estimated token budget for active model-invocable `<available_skills>` entries. */
  readonly catalogTokenBudget: number
  /** Days without invocation before an auto-invocable skill is flagged as stale. */
  readonly staleAfterDays: number
  /** Jaccard similarity cutoff for flagging routing description overlaps. */
  readonly overlapThreshold: number
  /** Maximum number of per-session usage rollups persisted in `state.json`. */
  readonly maxTrackedSessions: number
  /** Optional allowlist of absolute workspace roots accepted by `workspace` scope operations. */
  readonly allowedWorkspaceRoots?: string[] | undefined
}

/** In-memory policy override for one session-scoped skill. */
interface SessionPolicy {
  readonly enabled: boolean
  readonly modelInvocable: boolean
}

/** Minimal structural surface of an optional `workspaceRegistry` service. */
interface WorkspaceRegistryLike {
  list(): readonly { readonly path: string }[]
}

/** Normalize an absolute directory path for cross-platform equality checks. */
function normalizeWorkspaceRoot(path: string): string {
  const resolved = resolve(path)
  /* v8 ignore next -- platform-specific path case folding */
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** One session-scoped skill that never touches disk. */
interface SessionSkill {
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly document: SkillDocument
  readonly dispose: () => void
}

/** Disk paths one managed skill occupies. */
interface DiskLocation {
  readonly root: string
  readonly target: string
  readonly lockFile: string
  readonly snapshotRoot: string
}

/** Validated address of one managed skill. */
interface ManagedLocation {
  readonly stateKey: string
  readonly workspacePath: string | undefined
  readonly disk: DiskLocation | undefined
}

/** Snapshots kept for one skill and the ones pruning drops. */
interface PrunedSnapshots {
  readonly retained: SkillSnapshotSummary[]
  readonly dropped: SkillSnapshotSummary[]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function invalidRequest(field: string, reason: string): RemoteError<'skill-manager/invalid-request'> {
  return new RemoteError('skill-manager/invalid-request', `invalid ${field}: ${reason}`, { field, reason })
}

function operationFailed(reason: string): RemoteError<'skill-manager/operation-failed'> {
  return new RemoteError('skill-manager/operation-failed', `skill operation failed: ${reason}`, { reason })
}

function notFound(name: string, scope: SkillScope): RemoteError<'skill-manager/not-found'> {
  return new RemoteError('skill-manager/not-found', `no managed ${scope} skill named "${name}"`, { name, scope })
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function treeInput(files: ReadonlyMap<string, Uint8Array>): SkillTreeInput {
  return Object.fromEntries(files)
}

/**
 * Reject a request map that is not a plain record of skill-relative paths.
 * @param value - candidate map received from a caller.
 * @param field - request field named in the rejection.
 * @returns the map.
 * @throws {RemoteError} `skill-manager/invalid-request` for arrays and class instances.
 */
function requirePlainRecord(value: unknown, field: string): Readonly<Record<string, string>> {
  if (!hasPlainPrototype(value) || Array.isArray(value)) {
    throw invalidRequest(field, 'must be a plain record of skill-relative paths')
  }
  return value as Record<string, string>
}

/**
 * Reject a proposal that carries no skill document.
 * @param files - decoded proposal.
 * @returns the UTF-8 text of `SKILL.md`.
 * @throws {RemoteError} `skill-manager/invalid-request` when `SKILL.md` is missing.
 */
function requireSkillDocument(files: ReadonlyMap<string, Uint8Array>): string {
  const raw = files.get(SKILL_DOCUMENT)
  if (raw === undefined) throw invalidRequest('files', `a managed skill requires ${SKILL_DOCUMENT}`)
  return Buffer.from(raw).toString('utf8')
}

/**
 * Enforce the audit gate of an install.
 * @param name - skill name named in the rejection.
 * @param report - deterministic audit of the proposed files.
 * @param acknowledged - digest the caller claims to have reviewed.
 * @throws {RemoteError} `skill-manager/audit-blocked` or `skill-manager/confirmation-required`.
 */
function assertAdmitted(name: string, report: SkillAuditReport, acknowledged: string | undefined): void {
  if (report.blocked) {
    throw new RemoteError('skill-manager/audit-blocked', `the audit blocked skill "${name}"`, { name, report })
  }
  if (report.requiresConfirmation && acknowledged !== report.digest) {
    throw new RemoteError('skill-manager/confirmation-required', `skill "${name}" needs audit confirmation`, {
      name, report,
    })
  }
}

/**
 * Reduce one audit report to the summary kept in durable state.
 * @param report - deterministic audit of an installed or proposed tree.
 * @returns the JSON-safe summary.
 */
function summarizeAudit(report: SkillAuditReport): SkillAuditSummary {
  return {
    riskLevel: report.riskLevel,
    digest: report.digest,
    companionScripts: [...report.companionScripts],
    findingCount: report.findings.length,
  }
}

/**
 * Keep the newest snapshots of one skill.
 * @param snapshots - every snapshot, oldest first.
 * @param limit - retained snapshot count.
 * @returns the retained snapshots and the ones to delete.
 */
function pruneSnapshots(snapshots: readonly SkillSnapshotSummary[], limit: number): PrunedSnapshots {
  const retained = snapshots.slice(-limit)
  return { retained, dropped: snapshots.slice(0, snapshots.length - retained.length) }
}

/**
 * Whether one durable record governs a skill the registry resolved.
 * @param record - durable record of a managed skill.
 * @param skill - summary the registry resolved.
 * @returns whether the record's policy applies to that skill.
 */
function policyApplies(record: ManagedSkillRecord, skill: SkillSummary): boolean {
  const directory = record.path
  if (directory === undefined || skill.path === undefined) return false
  const inside = relative(directory, skill.path)
  return !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`)
}

/**
 * Bounded text of one file side of a diff.
 * @param bytes - file content, or `undefined` when the side is absent.
 * @param limit - largest rendered text file.
 * @returns the text, or `undefined` for absent, binary, and oversized sides.
 */
function diffText(bytes: Uint8Array | undefined, limit: number): string | undefined {
  if (bytes === undefined || bytes.byteLength > limit || isBinaryBytes(bytes)) return undefined
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Compare one path between an installed tree and a proposal.
 * @param path - normalized skill-relative path.
 * @param before - installed bytes, or `undefined` when absent.
 * @param after - proposed bytes, or `undefined` when absent.
 * @param limit - largest rendered text file.
 * @returns the file's change.
 */
function diffOf(path: string, before: Uint8Array | undefined, after: Uint8Array | undefined, limit: number): SkillFileDiff {
  const status = before === undefined
    ? 'added'
    : after === undefined
      ? 'removed'
      : Buffer.compare(before, after) === 0 ? 'unchanged' : 'modified'
  const binary = (before !== undefined && isBinaryBytes(before))
    || (after !== undefined && isBinaryBytes(after))
  const beforeText = diffText(before, limit)
  const afterText = diffText(after, limit)
  return {
    path,
    status,
    binary,
    ...beforeText === undefined ? {} : { before: beforeText },
    ...afterText === undefined ? {} : { after: afterText },
  }
}

/**
 * Assemble the client-safe view of one managed skill.
 * @param record - durable record.
 * @param document - parsed `SKILL.md` of the installed tree.
 * @param files - installed files keyed by normalized path.
 * @param lock - lock entry of the skill, when its scope keeps one.
 * @returns the installed skill entry.
 */
function entryOf(
  record: ManagedSkillRecord,
  document: SkillDocument,
  files: ReadonlyMap<string, Uint8Array>,
  lock: SkillLockEntry | undefined,
): InstalledSkillEntry {
  const fileList = [...files.keys()].sort(compareNames)
  const packGuides = detectSkillPackGuides(fileList)
  return {
    name: record.name,
    description: document.description,
    scope: record.scope,
    ...record.path === undefined ? {} : { path: record.path },
    enabled: record.enabled,
    modelInvocable: record.modelInvocable ?? document.invocation.modelInvocable,
    userInvocable: document.invocation.userInvocable,
    ...lock === undefined ? {} : { lock },
    ...record.lastAudit === undefined ? {} : { lastAudit: record.lastAudit },
    snapshots: record.snapshots,
    files: fileList,
    ...packGuides.length === 0 ? {} : { packGuides },
  }
}

/** Whether two persisted audit summaries represent the same audit result. */
function sameAuditSummary(left: SkillAuditSummary | undefined, right: SkillAuditSummary): boolean {
  return left !== undefined
    && left.digest === right.digest
    && left.riskLevel === right.riskLevel
    && left.findingCount === right.findingCount
}

/** Display path kept for an external or bundled skill so disabled entries stay inspectable. */
function externalSkillPath(skill: SkillSummary): string | undefined {
  return skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path : skill.path
}

/** Local skill root directory and cached display path resolved from a live skill or policy record. */
function resolveExternalDirectory(
  live: SkillSummary | undefined,
  cached: ExternalSkillPolicyRecord | undefined,
): { readonly directory: string; readonly path: string } | undefined {
  if (live?.resourceBase?.kind === 'directory') {
    return { directory: live.resourceBase.path, path: live.resourceBase.path }
  }
  if (live?.path !== undefined) return { directory: dirname(live.path), path: live.path }
  if (cached?.path !== undefined) {
    const directory = basename(cached.path).toLowerCase() === 'skill.md' ? dirname(cached.path) : cached.path
    return { directory, path: cached.path }
  }
  return undefined
}

/** Display metadata taken from a live external skill, falling back to its persisted record. */
function externalMetadata(
  live: SkillSummary | undefined,
  cached: ExternalSkillPolicyRecord | undefined,
): {
  readonly description: string
  readonly source: string
  readonly provider: string
  readonly path?: string
  readonly userInvocable: boolean
} | undefined {
  if (live !== undefined) {
    const path = externalSkillPath(live)
    return {
      description: live.description,
      source: live.source,
      provider: live.provider,
      ...path === undefined ? {} : { path },
      userInvocable: live.invocation.userInvocable,
    }
  }
  if (cached === undefined) return undefined
  return {
    description: cached.description,
    source: cached.source,
    provider: cached.provider,
    ...cached.path === undefined ? {} : { path: cached.path },
    userInvocable: cached.userInvocable,
  }
}

/** Assemble the client-safe entry for one persisted external skill policy record. */
function externalEntryOf(record: ExternalSkillPolicyRecord): ExternalSkillEntry {
  return {
    name: record.name,
    description: record.description,
    source: record.source,
    provider: record.provider,
    ...record.path === undefined ? {} : { path: record.path },
    enabled: record.enabled,
    modelInvocable: record.modelInvocable ?? true,
    userInvocable: record.userInvocable,
    packGuides: [...record.packGuides ?? []],
    ...record.lastAudit === undefined ? {} : { lastAudit: record.lastAudit },
  }
}

/** Collect bounded relative paths under `<dir>/guides/` without following symlinks or throwing on read errors. */
async function listPackGuides(dir: string, limit: number): Promise<string[]> {
  const collected: string[] = []
  async function walk(current: string, prefix: string): Promise<void> {
    let entries: string[]
    try {
      entries = (await readdir(current)).sort(compareNames)
    } catch (error) {
      // Missing or unreadable guides directories simply report no Skill Pack guides.
      void error
      return
    }
    for (const name of entries) {
      if (collected.length >= limit) return
      const full = join(current, name)
      const rel = `${prefix}/${name}`
      let stats
      try {
        stats = await lstat(full)
      } catch (error) {
        // Skip entries that disappear or cannot be statted during read-only listing.
        void error
        continue
      }
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        await walk(full, rel)
      } else if (stats.isFile()) {
        collected.push(rel)
      }
    }
  }
  await walk(join(dir, 'guides'), 'guides')
  return detectSkillPackGuides(collected)
}

/** Pre-check file count and total size of a skill directory before loading file contents into memory. */
async function assertDirectoryBounds(dir: string, limits: SkillTreeLimits): Promise<void> {
  const excludedDirs = new Set(['.git', '__pycache__', '__pypackages__'])
  let fileCount = 0
  let totalBytes = 0
  async function walk(current: string, isRoot: boolean): Promise<void> {
    const names = (await readdir(current)).sort(compareNames)
    for (const name of names) {
      if (isRoot && name === 'metadata.json') continue
      const full = join(current, name)
      const stats = await lstat(full)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        if (!excludedDirs.has(name)) await walk(full, false)
        continue
      }
      if (!stats.isFile()) continue
      fileCount += 1
      totalBytes += stats.size
      if (fileCount > limits.maxFiles) {
        throw new RemoteError(
          'skill-manager/limit-exceeded',
          `skill exceeds maxFiles (${String(fileCount)} > ${String(limits.maxFiles)})`,
          { kind: 'files', actual: fileCount, limit: limits.maxFiles },
        )
      }
      if (totalBytes > limits.maxSkillBytes) {
        throw new RemoteError(
          'skill-manager/limit-exceeded',
          `skill exceeds maxSkillBytes (${String(totalBytes)} > ${String(limits.maxSkillBytes)})`,
          { kind: 'bytes', actual: totalBytes, limit: limits.maxSkillBytes },
        )
      }
    }
  }
  await walk(dir, true)
}

/** Reject a file tree that exceeds configured count or byte limits. */
function assertTreeBounds(files: Readonly<Record<string, Uint8Array>>, limits: SkillTreeLimits): void {
  const entries = Object.values(files)
  if (entries.length > limits.maxFiles) {
    throw new RemoteError(
      'skill-manager/limit-exceeded',
      `skill exceeds maxFiles (${String(entries.length)} > ${String(limits.maxFiles)})`,
      { kind: 'files', actual: entries.length, limit: limits.maxFiles },
    )
  }
  let totalBytes = 0
  for (const bytes of entries) totalBytes += bytes.byteLength
  if (totalBytes > limits.maxSkillBytes) {
    throw new RemoteError(
      'skill-manager/limit-exceeded',
      `skill exceeds maxSkillBytes (${String(totalBytes)} > ${String(limits.maxSkillBytes)})`,
      { kind: 'bytes', actual: totalBytes, limit: limits.maxSkillBytes },
    )
  }
}

/**
 * Installed directory of a disk-scoped record.
 * @param record - durable record of a user or workspace skill.
 * @returns the absolute skill directory.
 * @throws {RemoteError} `skill-manager/operation-failed` for a record that lost its path.
 */
function requireDirectory(record: ManagedSkillRecord): string {
  if (record.path === undefined) throw operationFailed('state-record-missing-path')
  return record.path
}

/**
 * Host service that installs, verifies, toggles, and rolls back managed skills.
 */
export default class SkillManager extends TypertRemoteService {
  static Config = z.object({
    dshHome: z.string(),
    stateDir: z.string(),
    maxSkillBytes: z.natural().min(1).default(5 * 1024 * 1024),
    maxFiles: z.natural().min(1).default(200),
    maxSnapshotsPerSkill: z.natural().min(1).default(5),
    maxPreviewFileBytes: z.natural().min(1).default(256 * 1024),
    catalogTokenBudget: z.natural().min(100).default(2000),
    staleAfterDays: z.natural().min(1).default(30),
    overlapThreshold: z.number().min(0.1).max(1).default(0.45),
    maxTrackedSessions: z.natural().min(10).default(500),
    allowedWorkspaceRoots: z.union([z.array(z.string()), z.const(undefined)]),
  })

  private readonly dshHome: string
  private readonly stateDir: string
  private readonly stateFile: string
  private readonly session = new Map<string, SessionSkill>()
  private readonly sessionPolicies = new Map<string, SessionPolicy>()
  private readonly lastPersistedUsage = new Map<string, string>()
  private state: SkillManagerState
  private usageHandle: ProjectionHandle<SkillUsageProjectionState> | undefined
  private usageSessions: SessionStore | undefined

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'skillManager')
    this.dshHome = resolveDshHome(config.dshHome)
    this.stateDir = config.stateDir ?? dshCachePath({ dshHome: this.dshHome }, 'skill-manager')
    this.stateFile = join(this.stateDir, 'state.json')
    this.state = readSkillManagerState(this.stateFile)
    ctx.inject(['skills'], (scope) => {
      scope.skills.registerPolicy({ name: POLICY_NAME, evaluate: skill => this.evaluatePolicy(skill) })
    })
    ctx.inject(['sessionProjections', 'sessions'], (inner) => {
      this.attachUsageProjection(inner)
    })
  }

  /**
   * Every managed skill the caller may see, sorted by name.
   * @param request - Workspace whose workspace-scoped skills are included.
   * @returns One entry per managed skill; a skill whose directory or document cannot be read is skipped.
   */
  @Remote
  async list(request: ManagedSkillListRequest): Promise<InstalledSkillEntry[]> {
    const workspace = request.workspacePath === undefined ? undefined : resolve(request.workspacePath)
    const records = Object.values(this.state.skills)
      .filter(record => record.scope !== 'session' && (record.scope !== 'workspace' || record.workspacePath === workspace))
    for (const name of this.session.keys()) {
      const policy = this.sessionPolicies.get(name)
      records.push({
        name,
        scope: 'session',
        enabled: policy?.enabled ?? true,
        ...policy === undefined ? {} : { modelInvocable: policy.modelInvocable },
        snapshots: [],
      })
    }
    const entries: InstalledSkillEntry[] = []
    for (const record of records) {
      try {
        entries.push(await this.describe(record))
      } catch (error) {
        this.ctx.logger.warn(`skill-manager: skipping ${record.scope} skill "${record.name}": ${messageOf(error)}`)
      }
    }
    return entries.sort((left, right) => compareNames(left.name, right.name))
  }

  /**
   * Install one proposed skill tree into its scope.
   * @param request - Proposed files, lock metadata, and the acknowledged audit digest for a risky tree.
   * @returns The installed entry, the audit report that admitted it, and the retained copy a replacement created.
   */
  @Remote
  async installSkill(request: SkillInstallFilesRequest): Promise<SkillInstallResult> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const decoded = decodeSkillTree(
      requirePlainRecord(request.files, 'files'),
      request.binaryFiles === undefined ? undefined : requirePlainRecord(request.binaryFiles, 'binaryFiles'),
      this.limits(),
    )
    const document = parseSkillDocument(requireSkillDocument(decoded.files), request.name)
    const report = auditSkillTree(treeInput(decoded.files))
    assertAdmitted(request.name, report, request.acknowledgedAuditDigest)
    const result = location.disk === undefined
      ? this.installInSession(request, decoded, document, report)
      : await this.installOnDisk(request, decoded, document, report, location, location.disk)
    this.announce()
    return result
  }

  /**
   * Compare one proposal against the installed tree without writing anything.
   * @param request - Installed skill to compare against and the proposed files.
   * @returns One diff per path in either tree, sorted by path; binary and oversized files carry no text.
   */
  @Remote
  async previewDiff(request: SkillDiffRequest): Promise<SkillFileDiff[]> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const installed = await this.loadFiles(this.requireRecord(location, request.name, request.scope))
    const proposed = decodeSkillTree(
      requirePlainRecord(request.files, 'files'),
      request.binaryFiles === undefined ? undefined : requirePlainRecord(request.binaryFiles, 'binaryFiles'),
      this.limits(),
    )
    const paths = [...new Set([...installed.keys(), ...proposed.files.keys()])].sort(compareNames)
    return paths.map(path => diffOf(path, installed.get(path), proposed.files.get(path), this.config.maxPreviewFileBytes))
  }

  /**
   * Bounded text view of one installed file.
   * @param request - Installed skill and the file's skill-relative path.
   * @returns The file's size and binary flag, plus its text when it is text within `maxPreviewFileBytes`.
   */
  @Remote
  async previewFile(request: SkillFilePreviewRequest): Promise<SkillFilePreview> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const files = await this.loadFiles(this.requireRecord(location, request.name, request.scope))
    let path: string
    try {
      path = normalizeSkillRelativePath(request.path)
    } catch (error) {
      throw invalidRequest('path', `unsafe path ${JSON.stringify(request.path)}: ${messageOf(error)}`)
    }
    const bytes = files.get(path)
    if (bytes === undefined) throw invalidRequest('path', `${JSON.stringify(path)} is not part of this skill`)
    const binary = isBinaryBytes(bytes)
    const truncated = !binary && bytes.byteLength > this.config.maxPreviewFileBytes
    return {
      path,
      size: bytes.byteLength,
      binary,
      truncated,
      ...binary || truncated ? {} : { content: Buffer.from(bytes).toString('utf8') },
    }
  }

  /**
   * Re-audit the installed tree and compare its digest with the lock entry.
   * @param request - Location of the installed skill.
   * @returns The live audit report, the locked hash when one exists, and whether the tree no longer matches it.
   */
  @Remote
  async auditInstalled(request: SkillLocationRequest): Promise<InstalledSkillAuditResult> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const record = this.requireRecord(location, request.name, request.scope)
    const files = await this.loadFiles(record)
    const report = auditSkillTree(treeInput(files))
    const lockedHash = record.scope === 'session'
      ? undefined
      : (await this.readLock(dirname(requireDirectory(record)))).skills[record.name]?.computedHash
    return {
      name: record.name,
      scope: record.scope,
      report,
      ...lockedHash === undefined ? {} : { lockedHash },
      tampered: lockedHash !== undefined && lockedHash !== report.digest,
    }
  }

  /**
   * Restore a retained pre-replacement copy.
   * @param request - Location of the skill and the snapshot to restore; omitted selects the newest.
   * @returns The restored entry and the snapshot it came from.
   */
  @Remote
  async rollback(request: SkillRollbackRequest): Promise<SkillRollbackResult> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const disk = location.disk
    const record = this.requireRecord(location, request.name, request.scope)
    const restored = request.snapshotId === undefined
      ? record.snapshots.at(-1)
      : record.snapshots.find(candidate => candidate.id === request.snapshotId)
    if (disk === undefined || restored === undefined) {
      throw new RemoteError('skill-manager/snapshot-not-found', `skill "${request.name}" has no such snapshot`, {
        name: request.name, snapshotId: request.snapshotId ?? '',
      })
    }
    await mkdir(disk.root, { recursive: true, mode: DIRECTORY_MODE })
    const result = await withFileLock(disk.lockFile, async () => {
      const lock = await this.readLock(disk.root)
      const previousLockExists = await pathExists(disk.lockFile)
      const restoredFiles = await this.readSnapshot(disk, restored)
      const report = auditSkillTree(treeInput(restoredFiles))
      if (report.digest !== restored.digest) {
        throw operationFailed('snapshot-integrity-mismatch')
      }
      assertAdmitted(request.name, report, report.digest)
      const existing = lock.skills[request.name]
      const restoredLock = existing === undefined ? undefined : { ...existing, computedHash: report.digest }
      const staging = join(disk.root, `${STAGING_PREFIX}${request.name}-${randomBytes(6).toString('hex')}`)
      await writeSkillTree(staging, restoredFiles)
      await swapSkillDirectory(disk.target, staging, {
        commit: async () => {
          if (restoredLock !== undefined) {
            const skills = { ...lock.skills, [request.name]: restoredLock }
            await this.writeLock(disk.root, { version: 2, skills })
          }
          try {
            await this.mutateState((draft) => {
              const stored = draft.skills[location.stateKey]
              if (stored !== undefined) stored.lastAudit = summarizeAudit(report)
            })
          } catch (error) {
            if (restoredLock !== undefined) {
              await this.restoreLock(disk.root, lock, previousLockExists)
            }
            throw error
          }
        },
        onStaleBackup: (backup, error) => {
          this.ctx.logger.warn(`skill-manager: stale backup ${backup}: ${messageOf(error)}`)
        },
      })
      const files = await this.loadFiles(record)
      const updated = { ...record, lastAudit: summarizeAudit(report) }
      return { entry: entryOf(updated, this.readDocument(record, files), files, restoredLock), restored }
    })
    this.announce()
    return result
  }

  /**
   * Persist the visibility and model-invocation override of one managed skill.
   * Session-scoped overrides remain in memory only.
   * @param request - Location of the skill and the overrides to persist.
   * @returns The entry as it reads after the override.
   */
  @Remote
  async setPolicy(request: SkillPolicyRequest): Promise<InstalledSkillEntry> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    this.requireRecord(location, request.name, request.scope)
    if (request.scope === 'session') {
      this.sessionPolicies.set(request.name, { enabled: request.enabled, modelInvocable: request.modelInvocable })
      this.announce()
      return await this.describe(this.requireRecord(location, request.name, request.scope))
    }
    if (location.disk !== undefined && !await pathExists(location.disk.target)) {
      throw notFound(request.name, request.scope)
    }
    await this.mutateState((draft) => {
      const stored = draft.skills[location.stateKey]
      if (stored === undefined) throw notFound(request.name, request.scope)
      draft.skills[location.stateKey] = {
        ...stored,
        enabled: request.enabled,
        modelInvocable: request.modelInvocable,
      }
    })
    this.announce()
    return await this.describe(this.requireRecord(location, request.name, request.scope))
  }

  /**
   * Combined inventory of managed skills and unmanaged local or bundled skills.
   * @param request - Optional workspace whose workspace-scoped skills are included.
   * @returns Managed skills alongside unmanaged external and bundled skills sorted by name.
   */
  @Remote
  async listInventory(request: ManagedSkillListRequest): Promise<SkillInventorySnapshot> {
    const managed = await this.list(request)
    const workspace = request.workspacePath === undefined ? undefined : resolve(request.workspacePath)
    const discovered = await this.listExternalDiscovered(request.workspacePath)
    const external: ExternalSkillEntry[] = []
    const seen = new Set<string>()
    for (const skill of discovered) {
      seen.add(skill.name)
      const policy = this.lookupExternalPolicy(skill.name, workspace)
      const packGuides = skill.resourceBase?.kind === 'directory'
        ? await listPackGuides(skill.resourceBase.path, this.config.maxFiles)
        : []
      const path = externalSkillPath(skill)
      external.push({
        name: skill.name,
        description: skill.description,
        source: skill.source,
        provider: skill.provider,
        ...path === undefined ? {} : { path },
        enabled: policy?.enabled ?? true,
        modelInvocable: policy?.modelInvocable ?? skill.invocation.modelInvocable,
        userInvocable: skill.invocation.userInvocable,
        packGuides,
        ...policy?.lastAudit === undefined ? {} : { lastAudit: policy.lastAudit },
      })
    }
    for (const policy of Object.values(this.state.externalPolicies ?? {})) {
      if (policy.workspacePath !== undefined && policy.workspacePath !== workspace) continue
      if (seen.has(policy.name) || policy.enabled) continue
      seen.add(policy.name)
      external.push(externalEntryOf(policy))
    }
    return {
      managed,
      external: external.sort((left, right) => compareNames(left.name, right.name)),
    }
  }

  /**
   * Compute catalog token budget, aggregated session usage telemetry, routing description overlaps,
   * and actionable entropy-reduction recommendations for the target workspace.
   * @param request - Optional workspace scope whose workspace-scoped skills are included.
   * @returns The deterministic governance report.
   */
  @Remote
  async getGovernance(request: SkillGovernanceRequest): Promise<SkillGovernanceReport> {
    const inventory = await this.listInventory(request)
    const workspace = request.workspacePath === undefined ? undefined : resolve(request.workspacePath)
    const candidates: GovernanceSkillCandidate[] = [
      ...inventory.managed.map((entry): GovernanceSkillCandidate => {
        const wsPath = entry.scope === 'workspace' ? workspace : undefined
        const stored = this.state.skills[skillStateKey(entry.scope, wsPath, entry.name)]
        return {
          name: entry.name,
          description: entry.description,
          enabled: entry.enabled,
          modelInvocable: entry.modelInvocable,
          targetKind: 'managed',
          scope: entry.scope,
          ...wsPath === undefined ? {} : { workspacePath: wsPath },
          ...stored?.installedAt === undefined ? {} : { installedAt: stored.installedAt },
        }
      }),
      ...inventory.external.map((entry): GovernanceSkillCandidate => ({
        name: entry.name,
        description: entry.description,
        enabled: entry.enabled,
        modelInvocable: entry.modelInvocable,
        targetKind: 'external',
        sourceLabel: entry.source,
        ...workspace === undefined ? {} : { workspacePath: workspace },
      })),
    ]
    const liveUsage: Record<string, SkillUsageProjectionState> = {}
    if (this.usageHandle !== undefined && this.usageSessions !== undefined) {
      for (const session of this.usageSessions.list()) {
        const snapshot = this.usageHandle.stateOf(session)
        if (Object.keys(snapshot.skills).length > 0) {
          liveUsage[String(session.id)] = snapshot
        }
      }
    }
    const usage = aggregateSkillUsage(this.state.sessionUsage ?? {}, liveUsage)
    const budget = computeCatalogBudget(candidates, this.config.catalogTokenBudget)
    const overlaps = detectDescriptionOverlaps(candidates, this.config.overlapThreshold)
    const now = Date.now()
    const recommendations = buildGovernanceRecommendations({
      candidates,
      usage,
      overlaps,
      now,
      staleAfterDays: this.config.staleAfterDays,
    })
    return {
      generatedAt: now,
      staleAfterDays: this.config.staleAfterDays,
      budget,
      usage,
      overlaps,
      recommendations,
    }
  }

  /**
   * Persist the visibility and model-invocation override of one unmanaged local or bundled skill.
   * @param request - External skill name, optional workspace path, and overrides to persist.
   * @returns The updated external skill entry including cached metadata.
   */
  @Remote
  async setExternalPolicy(request: ExternalSkillPolicyRequest): Promise<ExternalSkillEntry> {
    if (!isSkillName(request.name)) {
      throw invalidRequest('name', `${JSON.stringify(request.name)} is not a kebab-case skill name`)
    }
    const workspace = request.workspacePath === undefined ? undefined : resolve(request.workspacePath)
    const discovered = await this.listExternalDiscovered(request.workspacePath)
    const live = discovered.find(skill => skill.name === request.name)
    const isWorkspaceSkill = live?.source.startsWith('workspace') === true
    const cached = this.lookupExternalPolicy(request.name, workspace)
    const meta = externalMetadata(live, cached)
    if (meta === undefined) throw notFound(request.name, 'user')
    const scopedWorkspace = isWorkspaceSkill ? workspace : cached?.workspacePath
    const key = externalPolicyKey(request.name, scopedWorkspace)
    const packGuides = live?.resourceBase?.kind === 'directory'
      ? await listPackGuides(live.resourceBase.path, this.config.maxFiles)
      : [...cached?.packGuides ?? []]
    const record: ExternalSkillPolicyRecord = {
      name: request.name,
      ...scopedWorkspace === undefined ? {} : { workspacePath: scopedWorkspace },
      enabled: request.enabled,
      modelInvocable: request.modelInvocable,
      description: meta.description,
      source: meta.source,
      provider: meta.provider,
      ...meta.path === undefined ? {} : { path: meta.path },
      userInvocable: meta.userInvocable,
      ...packGuides.length === 0 ? {} : { packGuides },
      ...cached?.lastAudit === undefined ? {} : { lastAudit: cached.lastAudit },
    }
    await this.mutateState((draft) => {
      draft.externalPolicies = { ...draft.externalPolicies, [key]: record }
    })
    this.announce()
    return externalEntryOf(record)
  }

  /**
   * Run a read-only static security audit against one unmanaged local or bundled skill directory.
   * @param request - External skill name and optional workspace path.
   * @returns The live audit report without modifying skill files.
   */
  @Remote
  async auditExternal(request: ExternalSkillAuditRequest): Promise<InstalledSkillAuditResult> {
    if (!isSkillName(request.name)) {
      throw invalidRequest('name', `${JSON.stringify(request.name)} is not a kebab-case skill name`)
    }
    const workspace = request.workspacePath === undefined ? undefined : resolve(request.workspacePath)
    const discovered = await this.listExternalDiscovered(request.workspacePath)
    const live = discovered.find(skill => skill.name === request.name)
    const cached = this.lookupExternalPolicy(request.name, workspace)
    const meta = externalMetadata(live, cached)
    const scope: SkillScope = meta?.source.startsWith('workspace') === true ? 'workspace' : 'user'
    if (meta === undefined) throw notFound(request.name, scope)
    const target = resolveExternalDirectory(live, cached)
    if (target === undefined) throw operationFailed('no-local-directory')
    const limits = this.limits()
    let rawFiles: Record<string, Uint8Array>
    try {
      await assertDirectoryBounds(target.directory, limits)
      rawFiles = await readSkillDirectory(target.directory)
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw operationFailed(`skill-unreadable: ${messageOf(error)}`)
    }
    assertTreeBounds(rawFiles, limits)
    const report = auditSkillTree(rawFiles)
    const summary = summarizeAudit(report)
    if (cached === undefined || !sameAuditSummary(cached.lastAudit, summary)) {
      const policyScopeWorkspace = scope === 'workspace' ? workspace : undefined
      const key = externalPolicyKey(request.name, policyScopeWorkspace)
      const packGuides = detectSkillPackGuides(Object.keys(rawFiles))
      const record: ExternalSkillPolicyRecord = {
        name: request.name,
        ...policyScopeWorkspace === undefined ? {} : { workspacePath: policyScopeWorkspace },
        enabled: cached?.enabled ?? true,
        ...cached?.modelInvocable === undefined ? {} : { modelInvocable: cached.modelInvocable },
        description: meta.description,
        source: meta.source,
        provider: meta.provider,
        path: target.path,
        userInvocable: meta.userInvocable,
        ...packGuides.length === 0 ? {} : { packGuides },
        lastAudit: summary,
      }
      await this.mutateState((draft) => {
        draft.externalPolicies = { ...draft.externalPolicies, [key]: record }
      })
      this.ctx.emit('skill-manager/changed')
    }
    return { name: request.name, scope, report, tampered: false }
  }

  /**
   * Remove one managed skill, its retained copies, and its lock entry.
   * @param request - Location of the skill to remove.
   */
  @Remote
  async uninstall(request: SkillUninstallRequest): Promise<void> {
    const location = this.locate(request.scope, request.workspacePath, request.name)
    const disk = location.disk
    if (disk === undefined) {
      const session = this.session.get(request.name)
      if (session === undefined) throw notFound(request.name, request.scope)
      session.dispose()
      this.session.delete(request.name)
      this.sessionPolicies.delete(request.name)
    } else {
      await mkdir(disk.root, { recursive: true, mode: DIRECTORY_MODE })
      await withFileLock(disk.lockFile, async () => {
        if (!await pathExists(disk.target)) throw notFound(request.name, request.scope)
        await rm(disk.target, { recursive: true, force: true })
        await rm(disk.snapshotRoot, { recursive: true, force: true })
        const lock = await this.readLock(disk.root)
        if (lock.skills[request.name] !== undefined) {
          const skills = Object.fromEntries(Object.entries(lock.skills).filter(([key]) => key !== request.name))
          await this.writeLock(disk.root, { version: 2, skills })
        }
        await this.mutateState((draft) => {
          draft.skills = Object.fromEntries(Object.entries(draft.skills).filter(([key]) => key !== location.stateKey))
        })
      })
    }
    this.announce()
  }

  /** Install bounds of this service. */
  private limits(): SkillTreeLimits {
    return { maxFiles: this.config.maxFiles, maxSkillBytes: this.config.maxSkillBytes }
  }

  /** Validate one request location and resolve the disk paths it addresses. */
  private locate(scope: string, workspacePath: string | undefined, name: string): ManagedLocation {
    if (!isSkillName(name)) throw invalidRequest('name', `${JSON.stringify(name)} is not a kebab-case skill name`)
    if (scope === 'workspace') {
      if (workspacePath === undefined || workspacePath === '') {
        throw invalidRequest('workspacePath', 'the workspace scope requires a workspace path')
      }
      const resolved = resolve(workspacePath)
      this.assertAllowedWorkspace(resolved)
      return {
        stateKey: skillStateKey(scope, resolved, name),
        workspacePath: resolved,
        disk: this.diskOf(join(resolved, '.dsh', 'skills'), name),
      }
    }
    if (scope !== 'user' && scope !== 'session') {
      throw invalidRequest('scope', `${JSON.stringify(scope)} is not a managed skill scope`)
    }
    if (workspacePath !== undefined) {
      throw invalidRequest('workspacePath', `the ${scope} scope takes no workspace path`)
    }
    return {
      stateKey: skillStateKey(scope, undefined, name),
      workspacePath: undefined,
      disk: scope === 'session' ? undefined : this.diskOf(join(this.dshHome, 'skills'), name),
    }
  }

  /** Disk paths one skill occupies inside a scope root. */
  private diskOf(root: string, name: string): DiskLocation {
    return {
      root,
      target: join(root, name),
      lockFile: join(root, LOCK_FILE_NAME),
      snapshotRoot: join(root, SNAPSHOTS_DIRECTORY, name),
    }
  }

  /** Reject caller-supplied workspace paths outside configured roots or registered workspaces. */
  private assertAllowedWorkspace(resolved: string): void {
    const normalized = normalizeWorkspaceRoot(resolved)
    const configuredRoots = this.config.allowedWorkspaceRoots
    if (configuredRoots !== undefined) {
      if (!configuredRoots.some(root => normalizeWorkspaceRoot(root) === normalized)) {
        throw invalidRequest('workspacePath', 'workspace path is not in allowedWorkspaceRoots')
      }
      return
    }
    const registry = (this.ctx as { get(name: string): unknown }).get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry !== undefined && typeof registry.list === 'function') {
      const allowed = registry.list().some(workspace => normalizeWorkspaceRoot(workspace.path) === normalized)
      if (!allowed) {
        throw invalidRequest('workspacePath', 'workspace path is not a registered workspace')
      }
    }
  }

  /** Restore a lock file to its pre-commit state after a failed state mutation. */
  private async restoreLock(root: string, previous: SkillsLockFile, existed: boolean): Promise<void> {
    try {
      if (existed) {
        await this.writeLock(root, previous)
      } else {
        await rm(join(root, LOCK_FILE_NAME), { force: true })
      }
    } catch (restoreError) {
      this.ctx.logger.warn(`skill-manager: failed to restore ${LOCK_FILE_NAME}: ${messageOf(restoreError)}`)
    }
  }

  /** Look up a workspace-scoped external policy before falling back to a global policy by skill name. */
  private lookupExternalPolicy(name: string, workspacePath?: string): ExternalSkillPolicyRecord | undefined {
    const policies = this.state.externalPolicies
    if (policies === undefined) return undefined
    if (workspacePath !== undefined) {
      const scoped = policies[externalPolicyKey(name, workspacePath)]
      if (scoped !== undefined) return scoped
    }
    return policies[name]
  }

  /** Durable record of one managed skill, or an in-memory session record. */
  private requireRecord(location: ManagedLocation, name: string, scope: SkillScope): ManagedSkillRecord {
    if (scope === 'session') {
      if (!this.session.has(name)) throw notFound(name, scope)
      const policy = this.sessionPolicies.get(name)
      return {
        name,
        scope,
        enabled: policy?.enabled ?? true,
        ...policy === undefined ? {} : { modelInvocable: policy.modelInvocable },
        snapshots: [],
      }
    }
    const stored = this.state.skills[location.stateKey]
    if (stored === undefined) throw notFound(name, scope)
    return stored
  }

  /** Installed files of one record. */
  private async loadFiles(record: ManagedSkillRecord): Promise<ReadonlyMap<string, Uint8Array>> {
    if (record.scope === 'session') {
      return (this.session.get(record.name) as SessionSkill).files
    }
    const directory = requireDirectory(record)
    try {
      return new Map(Object.entries(await readSkillDirectory(directory)))
    } catch (error) {
      if (isMissing(error)) throw notFound(record.name, record.scope)
      throw operationFailed(`skill-unreadable: ${messageOf(error)}`)
    }
  }

  /** Parse the installed `SKILL.md` of one record. */
  private readDocument(record: ManagedSkillRecord, files: ReadonlyMap<string, Uint8Array>): SkillDocument {
    const raw = files.get(SKILL_DOCUMENT)
    if (raw === undefined) throw operationFailed('skill-document-missing')
    try {
      return parseSkillDocument(Buffer.from(raw).toString('utf8'), record.name)
    } catch (error) {
      throw operationFailed(`skill-document-invalid: ${messageOf(error)}`)
    }
  }

  /** Complete client-safe view of one record. */
  private async describe(record: ManagedSkillRecord): Promise<InstalledSkillEntry> {
    const files = await this.loadFiles(record)
    const document = this.readDocument(record, files)
    const lock = record.scope === 'session'
      ? undefined
      : (await this.readLock(dirname(requireDirectory(record)))).skills[record.name]
    return entryOf(record, document, files, lock)
  }

  /** Lock document of one scope root; a missing file is an empty lock. */
  private async readLock(root: string): Promise<SkillsLockFile> {
    let raw: string
    try {
      raw = await readFile(join(root, LOCK_FILE_NAME), 'utf8')
    } catch (error) {
      if (isMissing(error)) return { version: 2, skills: {} }
      throw operationFailed(`lock-unreadable: ${messageOf(error)}`)
    }
    try {
      return parseSkillsLock(raw)
    } catch (error) {
      throw operationFailed(`lock-invalid: ${messageOf(error)}`)
    }
  }

  /** Replace the lock document of one scope root. */
  private async writeLock(root: string, lock: SkillsLockFile): Promise<void> {
    await writeFileAtomic(join(root, LOCK_FILE_NAME), stringifySkillsLock(lock), {
      mode: FILE_MODE, dirMode: DIRECTORY_MODE,
    })
  }

  /** Read-modify-write the durable state under its own file lock. */
  private async mutateState<T>(mutate: (state: SkillManagerState) => T): Promise<T> {
    await mkdir(this.stateDir, { recursive: true, mode: DIRECTORY_MODE })
    return await withFileLock(this.stateFile, async () => {
      const draft = readSkillManagerState(this.stateFile)
      const result = mutate(draft)
      await writeFileAtomic(this.stateFile, stringifySkillManagerState(draft), {
        mode: FILE_MODE, dirMode: DIRECTORY_MODE,
      })
      this.state = draft
      return result
    })
  }

  /** Retain the pre-replacement tree of one skill, when it exists. */
  private async snapshot(disk: DiskLocation, entry: SkillLockEntry | undefined): Promise<SkillSnapshotSummary | undefined> {
    if (!await pathExists(disk.target)) return undefined
    let digest: string
    try {
      digest = await computeSkillFolderHash(disk.target)
    } catch (error) {
      throw operationFailed(`snapshot-unreadable: ${messageOf(error)}`)
    }
    const createdAt = Date.now()
    const id = `${createdAt}-${randomBytes(4).toString('hex')}`
    await copySkillSnapshot(disk.target, join(disk.snapshotRoot, id))
    return {
      id,
      digest,
      createdAt,
      ...entry?.version === undefined ? {} : { version: entry.version },
      ...entry?.commit === undefined ? {} : { commit: entry.commit },
      ...entry?.source === undefined ? {} : { source: entry.source },
    }
  }

  /** Read one retained copy back into memory. */
  private async readSnapshot(disk: DiskLocation, snapshot: SkillSnapshotSummary): Promise<ReadonlyMap<string, Uint8Array>> {
    try {
      return new Map(Object.entries(await readSkillDirectory(join(disk.snapshotRoot, snapshot.id))))
    } catch (error) {
      throw operationFailed(`snapshot-unreadable: ${messageOf(error)}`)
    }
  }

  /** Delete the snapshot directories pruning dropped. */
  private async dropSnapshots(disk: DiskLocation, dropped: readonly SkillSnapshotSummary[]): Promise<void> {
    for (const snapshot of dropped) {
      try {
        await rm(join(disk.snapshotRoot, snapshot.id), { recursive: true, force: true })
      } catch (error) {
        this.ctx.logger.warn(`skill-manager: stale snapshot ${snapshot.id}: ${messageOf(error)}`)
      }
    }
  }

  /** Install one proposal into a user or workspace scope. */
  private async installOnDisk(
    request: SkillInstallFilesRequest,
    decoded: DecodedSkillTree,
    document: SkillDocument,
    report: SkillAuditReport,
    location: ManagedLocation,
    disk: DiskLocation,
  ): Promise<SkillInstallResult> {
    await mkdir(disk.root, { recursive: true, mode: DIRECTORY_MODE })
    return await withFileLock(disk.lockFile, async () => {
      const lock = await this.readLock(disk.root)
      const previousLockExists = await pathExists(disk.lockFile)
      const snapshot = await this.snapshot(disk, lock.skills[request.name])
      const entry: SkillLockEntry = { ...request.lock, computedHash: report.digest, installMode: 'copy' }
      const staging = join(disk.root, `${STAGING_PREFIX}${request.name}-${randomBytes(6).toString('hex')}`)
      await writeSkillTree(staging, decoded.files)
      let committedRecord: ManagedSkillRecord | undefined
      let droppedSnapshots: readonly SkillSnapshotSummary[] = []
      await swapSkillDirectory(disk.target, staging, {
        commit: async () => {
          await this.writeLock(disk.root, { version: 2, skills: { ...lock.skills, [request.name]: entry } })
          try {
            await this.mutateState((draft) => {
              const fresh = draft.skills[location.stateKey]
              const pruned = pruneSnapshots(
                [...fresh?.snapshots ?? [], ...snapshot === undefined ? [] : [snapshot]],
                this.config.maxSnapshotsPerSkill,
              )
              droppedSnapshots = pruned.dropped
              const modelInvocable = request.modelInvocable ?? fresh?.modelInvocable
              const next: ManagedSkillRecord = {
                name: request.name,
                scope: request.scope,
                ...location.workspacePath === undefined ? {} : { workspacePath: location.workspacePath },
                path: disk.target,
                enabled: fresh?.enabled ?? true,
                ...modelInvocable === undefined ? {} : { modelInvocable },
                snapshots: pruned.retained,
                lastAudit: summarizeAudit(report),
                installedAt: Date.now(),
              }
              draft.skills[location.stateKey] = next
              committedRecord = next
            })
          } catch (error) {
            await this.restoreLock(disk.root, lock, previousLockExists)
            throw error
          }
        },
        onStaleBackup: (backup, error) => {
          this.ctx.logger.warn(`skill-manager: stale backup ${backup}: ${messageOf(error)}`)
        },
      })
      await this.dropSnapshots(disk, droppedSnapshots)
      const record = committedRecord as ManagedSkillRecord
      return {
        entry: entryOf(record, document, decoded.files, entry),
        report,
        ...snapshot === undefined ? {} : { snapshotCreated: snapshot },
      }
    })
  }

  /** Install one proposal into the running session without touching disk. */
  private installInSession(
    request: SkillInstallFilesRequest,
    decoded: DecodedSkillTree,
    document: SkillDocument,
    report: SkillAuditReport,
  ): SkillInstallResult {
    const skills = this.ctx.get('skills')
    if (skills === undefined) throw operationFailed('skills-unavailable')
    const previous = this.session.get(request.name)
    const previousPolicy = this.sessionPolicies.get(request.name)
    const effectiveModelInvocable = request.modelInvocable ?? previousPolicy?.modelInvocable ?? document.invocation.modelInvocable
    const buildRegistration = (doc: SkillDocument, modelInvocable: boolean) => ({
      name: doc.name,
      description: doc.description,
      ...doc.whenToUse === undefined ? {} : { whenToUse: doc.whenToUse },
      invocation: { modelInvocable, userInvocable: doc.invocation.userInvocable },
      source: SESSION_SOURCE,
      provider: SESSION_PROVIDER,
      content: doc.body,
    })
    previous?.dispose()
    let dispose: () => void
    try {
      dispose = skills.register(buildRegistration(document, effectiveModelInvocable))
    } catch (error) {
      if (previous !== undefined) {
        try {
          const restoredDispose = skills.register(buildRegistration(
            previous.document,
            previousPolicy?.modelInvocable ?? previous.document.invocation.modelInvocable,
          ))
          this.session.set(request.name, { ...previous, dispose: restoredDispose })
        } catch (restoreError) {
          this.ctx.logger.warn(`skill-manager: failed to restore session skill "${request.name}": ${messageOf(restoreError)}`)
        }
      }
      throw error
    }
    this.session.set(request.name, { files: decoded.files, document, dispose })
    if (request.modelInvocable !== undefined || previousPolicy !== undefined) {
      this.sessionPolicies.set(request.name, {
        enabled: previousPolicy?.enabled ?? true,
        modelInvocable: effectiveModelInvocable,
      })
    }
    const record: ManagedSkillRecord = {
      name: request.name,
      scope: 'session',
      enabled: previousPolicy?.enabled ?? true,
      ...request.modelInvocable === undefined && previousPolicy === undefined ? {} : { modelInvocable: effectiveModelInvocable },
      snapshots: [],
      lastAudit: summarizeAudit(report),
    }
    return { entry: entryOf(record, document, decoded.files, undefined), report }
  }

  /** Active skills from `ctx.skills` that are not governed by a managed skill record. */
  private async listExternalDiscovered(workspacePath: string | undefined): Promise<SkillSummary[]> {
    const skills = this.ctx.get('skills')
    if (skills === undefined) return []
    const workspace = workspacePath === undefined ? undefined : resolve(workspacePath)
    const discovered = await skills.list(workspace === undefined ? {} : { cwd: workspace })
    return discovered.filter(skill => !this.isManagedSkill(skill))
  }

  /** Whether one discovered skill is owned by a managed record or in-memory session install. */
  private isManagedSkill(skill: SkillSummary): boolean {
    if (skill.provider === SESSION_PROVIDER) return true
    return Object.values(this.state.skills)
      .some(record => record.name === skill.name && policyApplies(record, skill))
  }

  /** Policy decision this service contributes for one resolved skill. */
  private evaluatePolicy(skill: SkillSummary): SkillPolicyDecision | undefined {
    if (skill.provider === SESSION_PROVIDER) {
      const sessionPolicy = this.sessionPolicies.get(skill.name)
      return sessionPolicy === undefined
        ? undefined
        : { enabled: sessionPolicy.enabled, modelInvocable: sessionPolicy.modelInvocable }
    }
    for (const record of Object.values(this.state.skills)) {
      if (record.name !== skill.name || !policyApplies(record, skill)) continue
      return {
        enabled: record.enabled,
        ...record.modelInvocable === undefined ? {} : { modelInvocable: record.modelInvocable },
      }
    }
    const externalWorkspace = skill.source.startsWith('workspace') && skill.path !== undefined
      ? resolve(dirname(skill.path), '..', '..', '..')
      : undefined
    const external = this.lookupExternalPolicy(skill.name, externalWorkspace)
    if (external === undefined) return undefined
    return {
      enabled: external.enabled,
      ...external.modelInvocable === undefined ? {} : { modelInvocable: external.modelInvocable },
    }
  }

  /** Re-evaluate every policy and notify listeners that managed skills changed. */
  private announce(): void {
    this.ctx.get('skills')?.invalidatePolicies()
    this.ctx.emit('skill-manager/changed')
  }

  /** Optionally register the host-only `skillUsage` projection and persist session rollups on turn end and disposal. */
  private attachUsageProjection(inner: Context): void {
    let active = true
    let handle: ProjectionHandle<SkillUsageProjectionState> | undefined
    const pendingPersists = new Set<Promise<void>>()

    const persistSession = (session: Session): void => {
      if (!active || handle === undefined) return
      const snapshot = handle.stateOf(session)
      if (Object.keys(snapshot.skills).length === 0) return
      const sessionId = String(session.id)
      const task = this.persistSessionUsage(sessionId, snapshot)
        .catch((error: unknown) => {
          this.ctx.logger.warn(`skill-manager: failed to persist usage for session "${sessionId}": ${messageOf(error)}`)
        })
        .finally(() => {
          pendingPersists.delete(task)
        })
      pendingPersists.add(task)
    }

    inner.effect(() => {
      const offEvent = inner.on('session/event', (session, event) => {
        if (event.type === 'turn/end') persistSession(session)
      })
      const offDisposed = inner.on('session/disposed', (session) => {
        persistSession(session)
      })
      void inner.sessionProjections.register(skillUsageProjectionDefinition).then(
        (acquired) => {
          if (!active) {
            void acquired.dispose()
            return
          }
          handle = acquired
          this.usageHandle = acquired
          this.usageSessions = inner.sessions
        },
        (error: unknown) => {
          this.ctx.logger.warn(`skill-manager: failed to register skillUsage projection: ${messageOf(error)}`)
        },
      )
      return async () => {
        active = false
        offEvent()
        offDisposed()
        if (handle !== undefined && this.usageHandle === handle) {
          this.usageHandle = undefined
          this.usageSessions = undefined
        }
        if (handle !== undefined) {
          const toDispose = handle
          handle = undefined
          await toDispose.dispose()
        }
        await Promise.allSettled(pendingPersists)
      }
    }, 'skill-manager: skillUsage projection')
  }

  /** Replace one session's usage rollup in durable state when changed, enforcing `maxTrackedSessions`. */
  private async persistSessionUsage(sessionId: string, snapshot: SkillUsageProjectionState): Promise<void> {
    const persistedSnapshot: SkillUsageProjectionState = { skills: snapshot.skills }
    const serialized = JSON.stringify(persistedSnapshot)
    if (this.lastPersistedUsage.get(sessionId) === serialized) return
    await this.mutateState((draft) => {
      draft.sessionUsage = pruneSessionUsage(
        { ...draft.sessionUsage, [sessionId]: persistedSnapshot },
        this.config.maxTrackedSessions,
      )
    })
    this.lastPersistedUsage.set(sessionId, serialized)
  }
}
