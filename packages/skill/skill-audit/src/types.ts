/**
 * Skills lock and audit record types.
 * @module @deepseek-ai/dsh-skill-audit/types
 */

/** Where a locked skill was installed from. */
export type SkillLockSourceType = 'github' | 'git' | 'well-known' | 'dsh-index' | 'local'

/** One skill entry in a version 2 `skills-lock.json`. */
export type SkillLockEntry = {
  readonly source: string
  readonly sourceType: SkillLockSourceType
  readonly computedHash: string
  readonly sourceUrl?: string
  readonly ref?: string
  readonly commit?: string
  readonly skillPath?: string
  readonly skillName?: string
  readonly version?: string
  readonly via?: string
  readonly computedHashScope?: 'skill-file'
  readonly wellKnownDigest?: string
  readonly installMode?: 'copy'
}

/** A parsed version 2 `skills-lock.json` document. */
export type SkillsLockFile = {
  readonly version: 2
  readonly skills: Readonly<Record<string, SkillLockEntry>>
}

/** Severity assigned to one audit finding. */
export type SkillAuditSeverity = 'info' | 'warn' | 'high' | 'blocked'

/** Overall risk level of an audited skill tree. */
export type SkillAuditRiskLevel = 'clean' | 'info' | 'warn' | 'high' | 'blocked'

/** One finding emitted by the static skill auditor. */
export type SkillAuditFinding = {
  readonly severity: SkillAuditSeverity
  readonly ruleId: string
  readonly file: string
  readonly line: number
  readonly excerpt: string
  readonly summary: string
}

/** Deterministic result of auditing a skill tree. */
export type SkillAuditReport = {
  readonly digest: string
  readonly riskLevel: SkillAuditRiskLevel
  readonly requiresConfirmation: boolean
  readonly blocked: boolean
  readonly companionScripts: readonly string[]
  readonly blockedBinaries: readonly string[]
  readonly findings: readonly SkillAuditFinding[]
}

/** Relative file contents of a skill tree keyed by relative path. */
export type SkillTreeInput = Readonly<Record<string, string | Uint8Array>>
