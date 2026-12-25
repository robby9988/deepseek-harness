/**
 * JSON-safe records and events of the skill manager Remote namespace.
 * @module @deepseek-ai/dsh-skill-manager/types
 */

import type { SkillAuditReport, SkillAuditRiskLevel, SkillLockEntry } from '@deepseek-ai/dsh-skill-audit'
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A request field is missing or unusable; `field` names the offending request field. */
    'skill-manager/invalid-request': { readonly field: string; readonly reason: string }
    /** No managed skill with this name exists in the requested scope. */
    'skill-manager/not-found': { readonly name: string; readonly scope: SkillScope }
    /** The proposed files exceed a configured install bound. */
    'skill-manager/limit-exceeded': { readonly kind: 'bytes' | 'files'; readonly actual: number; readonly limit: number }
    /** The audit blocked the proposed files; nothing was written. */
    'skill-manager/audit-blocked': { readonly name: string; readonly report: SkillAuditReport }
    /** The audit requires confirmation; re-send with `acknowledgedAuditDigest` equal to the report digest. */
    'skill-manager/confirmation-required': { readonly name: string; readonly report: SkillAuditReport }
    /** No snapshot with this id exists for the skill; `snapshotId` is empty when the skill has no snapshot at all. */
    'skill-manager/snapshot-not-found': { readonly name: string; readonly snapshotId: string }
    /** The operation could not complete; `reason` is a stable machine-readable token. */
    'skill-manager/operation-failed': { readonly reason: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * An installed skill, its lock entry, its snapshots, or its policy override
     * changed. The notification carries no diff; consumers refetch the entries
     * they display.
     * @mode emit
     */
    'skill-manager/changed'(): void
  }
}

/** Scope that owns one managed skill: the user home, one workspace, or the running session. */
export type SkillScope = 'user' | 'workspace' | 'session'

/** One retained pre-replacement copy of an installed skill. */
export type SkillSnapshotSummary = {
  readonly id: string
  readonly digest: string
  readonly createdAt: number
  readonly version?: string
  readonly commit?: string
  readonly source?: string
}

/** Audit summary recorded when the manager last wrote or verified a skill. */
export type SkillAuditSummary = {
  readonly riskLevel: SkillAuditRiskLevel
  readonly digest: string
  readonly companionScripts: readonly string[]
  readonly findingCount: number
}

/** One managed skill as the manager currently knows it. */
export type InstalledSkillEntry = {
  readonly name: string
  readonly description: string
  readonly scope: SkillScope
  readonly path?: string
  readonly enabled: boolean
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly lock?: SkillLockEntry
  readonly lastAudit?: SkillAuditSummary
  readonly snapshots: readonly SkillSnapshotSummary[]
  readonly files: readonly string[]
  readonly packGuides?: readonly string[]
}

/** One unmanaged local or bundled skill governed via persisted policy overrides. */
export type ExternalSkillEntry = {
  readonly name: string
  readonly description: string
  readonly source: string
  readonly provider: string
  readonly path?: string
  readonly enabled: boolean
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly packGuides: readonly string[]
  readonly lastAudit?: SkillAuditSummary
}

/** Combined inventory of managed skills and unmanaged local or bundled skills. */
export type SkillInventorySnapshot = {
  readonly managed: readonly InstalledSkillEntry[]
  readonly external: readonly ExternalSkillEntry[]
}

/** Persisted visibility and model-invocation override for one external or bundled skill. */
export type ExternalSkillPolicyRequest = {
  readonly name: string
  readonly workspacePath?: string
  readonly enabled: boolean
  readonly modelInvocable: boolean
}

/** Read-only security audit request for one external or bundled skill. */
export type ExternalSkillAuditRequest = {
  readonly name: string
  readonly workspacePath?: string
}

/** Bounded text view of one installed file. */
export type SkillFilePreview = {
  readonly path: string
  readonly size: number
  readonly binary: boolean
  readonly truncated: boolean
  readonly content?: string
}

/** One file's change between the installed tree and a proposal. */
export type SkillFileDiff = {
  readonly path: string
  readonly status: 'added' | 'modified' | 'removed' | 'unchanged'
  readonly binary: boolean
  readonly before?: string
  readonly after?: string
}

/** Live audit of one installed skill against its lock entry. */
export type InstalledSkillAuditResult = {
  readonly name: string
  readonly scope: SkillScope
  readonly report: SkillAuditReport
  readonly lockedHash?: string
  readonly tampered: boolean
}

/** Files and lock metadata of one install; `files` carries UTF-8 text and `binaryFiles` base64 bytes. */
export type SkillInstallFilesRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly files: Readonly<Record<string, string>>
  readonly binaryFiles?: Readonly<Record<string, string>>
  readonly lock: Omit<SkillLockEntry, 'computedHash' | 'installMode'>
  readonly acknowledgedAuditDigest?: string
  readonly modelInvocable?: boolean
}

/** Committed install plus the audit report that admitted it. */
export type SkillInstallResult = {
  readonly entry: InstalledSkillEntry
  readonly report: SkillAuditReport
  readonly snapshotCreated?: SkillSnapshotSummary
}

/** Location of one managed skill; `workspacePath` is required for the `workspace` scope. */
export type SkillLocationRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
}

/** Installed skills to enumerate; `workspacePath` adds that workspace's skills. */
export type ManagedSkillListRequest = {
  readonly workspacePath?: string
}

/** One installed file to preview. */
export type SkillFilePreviewRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly path: string
}

/** Proposed files to compare against an installed skill. */
export type SkillDiffRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly files: Readonly<Record<string, string>>
  readonly binaryFiles?: Readonly<Record<string, string>>
}

/** Snapshot to restore; omitted selects the newest snapshot. */
export type SkillRollbackRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly snapshotId?: string
}

/** Restored skill plus the snapshot it came from. */
export type SkillRollbackResult = {
  readonly entry: InstalledSkillEntry
  readonly restored: SkillSnapshotSummary
}

/** Persisted visibility and model-invocation override for one managed skill. */
export type SkillPolicyRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly enabled: boolean
  readonly modelInvocable: boolean
}

/** Skill to remove from its scope. */
export type SkillUninstallRequest = {
  readonly name: string
  readonly scope: SkillScope
  readonly workspacePath?: string
}

/** Optional workspace scope for computing a skill catalog governance report. */
export type SkillGovernanceRequest = {
  readonly workspacePath?: string
}

/** Aggregated invocation telemetry for one skill across live and persisted sessions. */
export type SkillUsageStats = {
  readonly totalCount: number
  readonly modelCount: number
  readonly manualCount: number
  readonly lastUsedAt: number | null
  readonly sessionCount: number
}

/** Budget classification for model-invocable `<available_skills>` entries. */
export type SkillCatalogBudgetStatus = 'healthy' | 'elevated' | 'over-budget'

/** Estimated token footprint of the active model-invocable skill catalog. */
export type SkillCatalogBudget = {
  readonly activeModelSkillCount: number
  readonly totalInstalledCount: number
  readonly totalCatalogChars: number
  readonly estimatedTokens: number
  readonly budgetTokens: number
  readonly ratio: number
  readonly status: SkillCatalogBudgetStatus
}

/** Pair of active model-invocable skills whose routing descriptions share significant terms. */
export type SkillDescriptionOverlap = {
  readonly skillA: string
  readonly skillB: string
  readonly similarity: number
  readonly sharedTerms: readonly string[]
}

/** One actionable Muse entropy-reduction or conflict-resolution recommendation. */
export type SkillGovernanceRecommendation = {
  readonly id: string
  readonly kind: 'demote-stale' | 'resolve-overlap' | 'resolve-shadow'
  readonly skillName: string
  readonly relatedSkillName?: string
  readonly targetKind: 'managed' | 'external'
  readonly scope?: SkillScope
  readonly workspacePath?: string
  readonly daysUnused?: number
  readonly similarity?: number
  readonly sharedTerms?: readonly string[]
  readonly scopes?: readonly string[]
  readonly suggestedAction: 'demote-to-manual' | 'disable'
}

/** Complete catalog budget, usage telemetry, overlap, and recommendation snapshot. */
export type SkillGovernanceReport = {
  readonly generatedAt: number
  readonly staleAfterDays: number
  readonly budget: SkillCatalogBudget
  readonly usage: Readonly<Record<string, SkillUsageStats>>
  readonly overlaps: readonly SkillDescriptionOverlap[]
  readonly recommendations: readonly SkillGovernanceRecommendation[]
}
