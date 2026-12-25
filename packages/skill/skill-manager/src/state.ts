/**
 * Durable sidecar state of the skill manager: policy overrides, snapshot
 * indexes, and last audit summaries of every managed skill.
 *
 * The state file is read on every mutation while holding its file lock, so a
 * concurrent writer can never lose an update, and it is validated on every read
 * so a damaged file fails loudly instead of silently dropping overrides.
 * @module @deepseek-ai/dsh-skill-manager/state
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { SkillAuditRiskLevel } from '@deepseek-ai/dsh-skill-audit'
import type { SkillAuditSummary, SkillScope, SkillSnapshotSummary } from './types.ts'
import { skillUsageProjectionStateSchema, type SkillUsageProjectionState } from './usage-projection.ts'

const RISK_LEVELS = ['clean', 'info', 'warn', 'high', 'blocked'] as const satisfies readonly SkillAuditRiskLevel[]
const SCOPES = ['user', 'workspace', 'session'] as const satisfies readonly SkillScope[]

const snapshotSchema = z.object({
  id: z.string(),
  digest: z.string(),
  createdAt: z.number(),
  version: z.string().optional(),
  commit: z.string().optional(),
  source: z.string().optional(),
})

const auditSchema = z.object({
  riskLevel: z.enum(RISK_LEVELS),
  digest: z.string(),
  companionScripts: z.array(z.string()),
  findingCount: z.number(),
})

const recordSchema = z.object({
  name: z.string(),
  scope: z.enum(SCOPES),
  workspacePath: z.string().optional(),
  path: z.string().optional(),
  enabled: z.boolean(),
  modelInvocable: z.boolean().optional(),
  snapshots: z.array(snapshotSchema),
  lastAudit: auditSchema.optional(),
  installedAt: z.number().nonnegative().optional(),
})

const externalPolicySchema = z.object({
  name: z.string(),
  workspacePath: z.string().optional(),
  enabled: z.boolean(),
  modelInvocable: z.boolean().optional(),
  description: z.string(),
  source: z.string(),
  provider: z.string(),
  path: z.string().optional(),
  userInvocable: z.boolean(),
  packGuides: z.array(z.string()).optional(),
  lastAudit: auditSchema.optional(),
})

const stateSchema = z.object({
  version: z.literal(1),
  skills: z.record(z.string(), recordSchema),
  externalPolicies: z.record(z.string(), externalPolicySchema).optional(),
  sessionUsage: z.record(z.string(), skillUsageProjectionStateSchema).optional(),
})

/** One managed skill's durable record. */
export interface ManagedSkillRecord {
  /** Kebab-case skill name. */
  name: string
  /** Scope that owns the skill. */
  scope: SkillScope
  /** Resolved workspace root of a `workspace` skill. */
  workspacePath?: string
  /** Installed directory of a user or workspace skill. */
  path?: string
  /** Whether the skill is visible to the model. */
  enabled: boolean
  /** Override of the document's `model-invocable` value. */
  modelInvocable?: boolean
  /** Retained pre-replacement copies, oldest first. */
  snapshots: readonly SkillSnapshotSummary[]
  /** Summary of the audit that last wrote this skill. */
  lastAudit?: SkillAuditSummary
  /** Unix epoch ms when this record was last installed or updated. */
  installedAt?: number
}

/** One external or bundled skill's durable policy override and cached display metadata. */
export interface ExternalSkillPolicyRecord {
  /** Kebab-case skill name. */
  name: string
  /** Resolved workspace root when this override is scoped to a workspace. */
  workspacePath?: string
  /** Whether the skill is visible to discovery and loading. */
  enabled: boolean
  /** Override of the skill's `model-invocable` value. */
  modelInvocable?: boolean
  /** Cached routing description so a disabled skill stays visible in the UI. */
  description: string
  /** Cached origin bucket such as `user-dsh`, `user-agents`, or `bundled`. */
  source: string
  /** Cached provider name that owns the skill. */
  provider: string
  /** Cached directory or instruction file path, when supplied. */
  path?: string
  /** Cached user-invocation flag. */
  userInvocable: boolean
  /** Cached relative Skill Pack guide paths. */
  packGuides?: readonly string[]
  /** Summary of the last read-only audit run on this external skill. */
  lastAudit?: SkillAuditSummary
}

/** Complete durable state of the manager. */
export interface SkillManagerState {
  /** Schema version of the document. */
  version: 1
  /** Managed skill records keyed by {@link skillStateKey}. */
  skills: Record<string, ManagedSkillRecord>
  /** Policy overrides and cached metadata for unmanaged local or bundled skills, keyed by name. */
  externalPolicies?: Record<string, ExternalSkillPolicyRecord>
  /** Durable per-session `skillUsage` projection rollups keyed by session id. */
  sessionUsage?: Record<string, SkillUsageProjectionState>
}

/**
 * Key of one managed skill inside {@link SkillManagerState}.
 * @param scope - scope that owns the skill.
 * @param workspacePath - resolved workspace root of a `workspace` skill; omitted for other scopes.
 * @param name - kebab-case skill name.
 * @returns the record key.
 */
export function skillStateKey(scope: SkillScope, workspacePath: string | undefined, name: string): string {
  return JSON.stringify([scope, workspacePath ?? null, name])
}

/**
 * Key of one external skill policy inside {@link SkillManagerState.externalPolicies}.
 * Global/user/bundled policies retain the bare skill name; workspace-scoped overrides include the workspace root.
 * @param name - kebab-case skill name.
 * @param workspacePath - workspace root when the override is workspace-scoped.
 * @returns the scoped policy key.
 */
export function externalPolicyKey(name: string, workspacePath?: string): string {
  return workspacePath === undefined ? name : JSON.stringify([resolve(workspacePath), name])
}

/**
 * Read and validate the durable state file; a missing file is an empty state.
 * @param file - absolute path of `state.json`.
 * @returns the validated state.
 * @throws {Error} when the file exists but is not a valid state document.
 */
export function readSkillManagerState(file: string): SkillManagerState {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, skills: {} }
    throw error
  }
  // The schema rejects every malformed document, so the validated value already has
  // the record shape; declaring the interfaces keeps optional fields exactly-optional.
  const validated: unknown = stateSchema.parse(JSON.parse(raw))
  return validated as SkillManagerState
}

/**
 * Serialize one state document for atomic replacement.
 * @param state - complete next state.
 * @returns the file content.
 */
export function stringifySkillManagerState(state: SkillManagerState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}
