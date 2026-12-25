/**
 * JSON-safe records and events of the skill market Remote namespace.
 * @module @deepseek-ai/dsh-skill-market/types
 */

import type { SkillAuditReport, SkillLockEntry } from '@deepseek-ai/dsh-skill-audit'
import type {
  InstalledSkillEntry, SkillFileDiff, SkillFilePreview, SkillScope, SkillSnapshotSummary,
} from '@deepseek-ai/dsh-skill-manager/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No configured source carries this id. */
    'skill-market/unknown-source': { readonly sourceId: string }
    /** The source is configured but unusable; only the user can fix it. */
    'skill-market/invalid-source': { readonly sourceId: string; readonly reason: string }
    /** The source lists no entry with this id. */
    'skill-market/unknown-entry': { readonly sourceId: string; readonly entryId: string }
    /** The entry could not be read into a skill tree; `reason` is a stable machine-readable token. */
    'skill-market/invalid-entry': { readonly sourceId: string; readonly entryId: string; readonly reason: string }
    /** A request field is missing or unusable; `field` names the offending request field. */
    'skill-market/invalid-request': { readonly field: string; readonly reason: string }
    /** The URL could not be read: network failure, timeout, redirect, or status. */
    'skill-market/fetch-failed': { readonly url: string; readonly reason: string }
    /** The URL's host is refused before any request is made. */
    'skill-market/blocked-host': { readonly url: string; readonly host: string }
    /** The response or the entry's files are larger than the configured bound. */
    'skill-market/too-large': { readonly url: string; readonly limit: number }
    /** The fetched index document does not match the shape the source kind declares. */
    'skill-market/invalid-index': { readonly url: string; readonly reason: string }
    /** The fetched archive could not be read within its bounds. */
    'skill-market/invalid-archive': { readonly url: string; readonly reason: string }
    /** The audit blocked the entry's files; nothing was written. */
    'skill-market/audit-blocked': { readonly name: string; readonly report: SkillAuditReport }
    /** The audit requires confirmation; re-send with `acknowledgedAuditDigest` equal to the report digest. */
    'skill-market/confirmation-required': { readonly name: string; readonly report: SkillAuditReport }
    /** A service this one delegates to is not mounted. */
    'skill-market/unavailable': { readonly service: 'settings' | 'skillManager'; readonly reason: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The configured sources changed, or a cached listing was dropped. The
     * notification carries no diff; consumers refetch the sources they display.
     * @mode emit
     */
    'skill-market/changed'(): void
  }
}

/** Source kinds the built-in adapters read; a later plugin may register another kind. */
export type SkillMarketSourceKind = 'skills-sh' | 'well-known' | 'dsh-index' | 'github'

/** One configured source as Settings or a profile file writes it. */
export type SkillMarketSourceConfig = {
  /** Stable lowercase source identifier unique within the configured list. */
  readonly id: string
  /** Adapter kind that reads this source, such as `skills-sh`, `well-known`, `dsh-index`, or `github`. */
  readonly kind: string
  /** Source address interpreted by the selected adapter. */
  readonly url: string
  /** Optional display label shown in Settings and the Skills discovery tab. */
  readonly title?: string
}

/** One configured source with the refusal that makes it unusable. */
export type SkillMarketSourceSummary = {
  readonly id: string
  readonly kind: string
  readonly url: string
  readonly title?: string
  readonly error?: string
}

/** One skill a source offers. */
export type SkillMarketEntry = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly author?: string
  readonly version?: string
  readonly tags: readonly string[]
  readonly homepage?: string
  readonly sourceUrl: string
  readonly ref?: string
  readonly commit?: string
  readonly skillPath?: string
}

/** One page request over a source's entries. */
export type SkillMarketQuery = {
  readonly text: string
  readonly offset: number
  readonly limit: number
  readonly refresh?: boolean
  /** Optional workspace path used to annotate workspace-scoped installs in `installedScopes`. */
  readonly workspacePath?: string
}

/** One page of a source's entries. */
export type SkillMarketSearchResult = {
  readonly sourceId: string
  readonly entries: readonly SkillMarketEntry[]
  readonly total: number
  readonly nextOffset: number | null
  /** Scopes each entry on this page is already installed in, keyed by entry id. */
  readonly installedScopes: Readonly<Record<string, readonly SkillScope[]>>
  readonly warnings: readonly string[]
}

/** Lock fields a source records for an entry; `computedHash` and `installMode` are the manager's to write. */
export type SkillMarketOrigin = Omit<SkillLockEntry, 'computedHash' | 'installMode'>

/** What one entry is compared against before it is installed. */
export type SkillMarketInspectRequest = {
  readonly scope?: SkillScope
  readonly workspacePath?: string
  readonly refresh?: boolean
}

/** What one entry holds before anything is written. */
export type SkillMarketInspection = {
  readonly entry: SkillMarketEntry
  readonly files: readonly SkillFilePreview[]
  readonly diff?: readonly SkillFileDiff[]
  readonly audit: SkillAuditReport
  readonly totalBytes: number
  readonly origin: SkillMarketOrigin
  /** Relative `guides/<...>.md` paths when the entry follows the layered Skill Pack layout. */
  readonly packGuides: readonly string[]
}

/** Where and how one entry is installed. */
export type SkillMarketInstallRequest = {
  readonly scope: SkillScope
  readonly workspacePath?: string
  readonly modelInvocable?: boolean
  readonly acknowledgedAuditDigest?: string
}

/** One committed install. */
export type SkillMarketInstallResult = {
  readonly entry: InstalledSkillEntry
  readonly audit: SkillAuditReport
  readonly lock: SkillLockEntry
  readonly snapshotCreated?: SkillSnapshotSummary
}
