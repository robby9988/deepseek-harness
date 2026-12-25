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
import { z } from 'zod'
import type { SkillAuditRiskLevel } from '@deepseek-ai/dsh-skill-audit'
import type { SkillAuditSummary, SkillScope, SkillSnapshotSummary } from './types.ts'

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
})

const stateSchema = z.object({
  version: z.literal(1),
  skills: z.record(z.string(), recordSchema),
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
}

/** Complete durable state of the manager. */
export interface SkillManagerState {
  /** Schema version of the document. */
  version: 1
  /** Managed skill records keyed by {@link skillStateKey}. */
  skills: Record<string, ManagedSkillRecord>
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
