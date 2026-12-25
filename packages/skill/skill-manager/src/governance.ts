/**
 * Pure Muse entropy-reduction and catalog budget governance engine.
 *
 * Computes catalog token budgets, description routing overlaps, aggregated
 * per-skill invocation statistics, and actionable demotion/disable
 * recommendations without touching disk or session stores.
 * @module @deepseek-ai/dsh-skill-manager/governance
 */

import type {
  SkillCatalogBudget, SkillCatalogBudgetStatus, SkillDescriptionOverlap, SkillGovernanceRecommendation,
  SkillScope, SkillUsageStats,
} from './types.ts'
import type { SkillUsageProjectionState } from './usage-projection.ts'

/** Milliseconds in one 24-hour day used for staleness checks. */
export const DAY_MS = 86_400_000

/** Description clamp matching `dsh-tool-skill`'s default rendered catalog entry length. */
const CATALOG_DESCRIPTION_MAX_LENGTH = 500

/** Common English stopwords excluded from description overlap scoring. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'when',
  'use', 'used', 'using', 'are', 'was', 'were', 'has', 'have', 'had', 'not',
  'but', 'can', 'will', 'all', 'any', 'our', 'out', 'via', 'per', 'etc',
])

/** Normalized skill entry fed into the pure governance analyzer. */
export interface GovernanceSkillCandidate {
  /** Kebab-case skill name. */
  readonly name: string
  /** Routing description displayed in `<available_skills>`. */
  readonly description: string
  /** Whether the skill is enabled for discovery and loading. */
  readonly enabled: boolean
  /** Whether the skill is visible to model auto-invocation. */
  readonly modelInvocable: boolean
  /** Owning lifecycle bucket targeted by policy recommendations. */
  readonly targetKind: 'managed' | 'external'
  /** Managed scope when `targetKind === 'managed'`. */
  readonly scope?: SkillScope
  /** Display origin label (for example `bundled` or `user-dsh`) when `targetKind === 'external'`. */
  readonly sourceLabel?: string
  /** Resolved workspace root when the skill belongs to a workspace scope. */
  readonly workspacePath?: string
  /** Unix epoch ms when the managed record was last installed or updated. */
  readonly installedAt?: number
}

/** Inputs required to derive actionable governance recommendations. */
export interface BuildRecommendationsInput {
  /** All managed and external candidates visible in the target workspace. */
  readonly candidates: readonly GovernanceSkillCandidate[]
  /** Aggregated usage telemetry keyed by skill name. */
  readonly usage: Readonly<Record<string, SkillUsageStats>>
  /** Detected description overlap pairs among active model-invocable skills. */
  readonly overlaps: readonly SkillDescriptionOverlap[]
  /** Current Unix epoch ms. */
  readonly now: number
  /** Days without invocation before an auto-invocable skill is flagged stale. */
  readonly staleAfterDays: number
}

/** Precedence rank matching DSH resolution order: session > workspace > user > external. */
function candidateRank(candidate: GovernanceSkillCandidate): number {
  if (candidate.targetKind === 'external') return 3
  if (candidate.scope === 'session') return 0
  if (candidate.scope === 'workspace') return 1
  return 2
}

/** Lexicographic comparison keeping sorting deterministic across locales. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Select the single winning enabled candidate per skill name.
 * @param candidates - Managed and external skill candidates.
 * @returns Winning enabled candidates keyed by skill name.
 */
function winningEnabledByName(candidates: readonly GovernanceSkillCandidate[]): Map<string, GovernanceSkillCandidate> {
  const winners = new Map<string, GovernanceSkillCandidate>()
  for (const candidate of candidates) {
    if (!candidate.enabled) continue
    const current = winners.get(candidate.name)
    if (current === undefined || candidateRank(candidate) < candidateRank(current)) {
      winners.set(candidate.name, candidate)
    }
  }
  return winners
}

/**
 * Render one normalized catalog line matching `dsh-tool-skill`'s `<available_skills>` format.
 * @param name - Kebab-case skill name.
 * @param description - Raw routing description.
 * @returns The clamped catalog line string.
 */
function catalogEntryLine(name: string, description: string): string {
  const normalized = description.replaceAll(/\s+/g, ' ').trim()
  const clamped = normalized.length <= CATALOG_DESCRIPTION_MAX_LENGTH
    ? normalized
    : `${normalized.slice(0, CATALOG_DESCRIPTION_MAX_LENGTH - 3)}...`
  return `- \`${name}\`: ${clamped}`
}

/** Matches one CJK Unified Ideograph across BMP, Extension A, and Compatibility ranges. */
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

/**
 * Estimate token count with separate weights for CJK Unified Ideographs and other characters.
 * @param text - Rendered catalog text.
 * @returns Rounded-up deterministic token estimate.
 */
export function estimateCatalogTokens(text: string): number {
  let cjkChars = 0
  let otherChars = 0
  for (const char of text) {
    if (CJK_CHAR.test(char)) {
      cjkChars += 1
    } else {
      otherChars += 1
    }
  }
  return Math.ceil(cjkChars * 0.7 + otherChars / 4)
}

/**
 * Merge persisted and live per-session skill usage projections without double-counting.
 * Live session entries overwrite persisted entries sharing the same session id.
 * @param persisted - Durable per-session usage rollups read from `state.json`.
 * @param live - Current in-memory snapshots read from live sessions' projection handles.
 * @returns Aggregated per-skill invocation stats keyed by skill name.
 */
export function aggregateSkillUsage(
  persisted: Readonly<Record<string, SkillUsageProjectionState>>,
  live: Readonly<Record<string, SkillUsageProjectionState>>,
): Record<string, SkillUsageStats> {
  const merged: Record<string, SkillUsageProjectionState> = { ...persisted, ...live }
  const totals = new Map<string, {
    modelCount: number
    manualCount: number
    lastUsedAt: number
    sessionCount: number
  }>()
  for (const sessionState of Object.values(merged)) {
    for (const [name, entry] of Object.entries(sessionState.skills)) {
      const count = entry.modelCount + entry.manualCount
      if (count <= 0) continue
      const current = totals.get(name)
      if (current === undefined) {
        totals.set(name, {
          modelCount: entry.modelCount,
          manualCount: entry.manualCount,
          lastUsedAt: entry.lastUsedAt,
          sessionCount: 1,
        })
      } else {
        current.modelCount += entry.modelCount
        current.manualCount += entry.manualCount
        current.lastUsedAt = Math.max(current.lastUsedAt, entry.lastUsedAt)
        current.sessionCount += 1
      }
    }
  }
  const result: Record<string, SkillUsageStats> = {}
  for (const [name, entry] of [...totals.entries()].sort(([left], [right]) => compareStrings(left, right))) {
    result[name] = {
      totalCount: entry.modelCount + entry.manualCount,
      modelCount: entry.modelCount,
      manualCount: entry.manualCount,
      lastUsedAt: entry.lastUsedAt,
      sessionCount: entry.sessionCount,
    }
  }
  return result
}

/**
 * Keep non-empty session usage rollups bounded to the newest `maxTrackedSessions` records.
 * @param sessions - Per-session usage rollups keyed by session id.
 * @param maxTrackedSessions - Maximum number of session records to retain.
 * @returns Pruned session usage map.
 */
export function pruneSessionUsage(
  sessions: Readonly<Record<string, SkillUsageProjectionState>>,
  maxTrackedSessions: number,
): Record<string, SkillUsageProjectionState> {
  const ranked: { readonly id: string; readonly state: SkillUsageProjectionState; readonly latest: number }[] = []
  for (const [id, state] of Object.entries(sessions)) {
    const entries = Object.values(state.skills)
    if (entries.length === 0) continue
    let latest = 0
    for (const entry of entries) {
      if (entry.lastUsedAt > latest) latest = entry.lastUsedAt
    }
    ranked.push({ id, state, latest })
  }
  ranked.sort((left, right) => right.latest - left.latest || compareStrings(right.id, left.id))
  const kept: Record<string, SkillUsageProjectionState> = {}
  for (const item of ranked.slice(0, maxTrackedSessions)) {
    kept[item.id] = item.state
  }
  return kept
}

/**
 * Compute the estimated token footprint of deduplicated enabled model-invocable skills.
 * @param candidates - Managed and external skill candidates.
 * @param budgetTokens - Configured token budget target for the active catalog.
 * @returns Deterministic catalog budget metrics and health classification.
 */
export function computeCatalogBudget(
  candidates: readonly GovernanceSkillCandidate[],
  budgetTokens: number,
): SkillCatalogBudget {
  const winners = [...winningEnabledByName(candidates).values()]
    .filter(candidate => candidate.modelInvocable)
    .sort((left, right) => compareStrings(left.name, right.name))
  const catalog = winners.map(candidate => catalogEntryLine(candidate.name, candidate.description)).join('\n')
  const totalCatalogChars = catalog.length
  const estimatedTokens = estimateCatalogTokens(catalog)
  const rawRatio = estimatedTokens / budgetTokens
  const status: SkillCatalogBudgetStatus = rawRatio < 0.75
    ? 'healthy'
    : rawRatio <= 1
      ? 'elevated'
      : 'over-budget'
  return {
    activeModelSkillCount: winners.length,
    totalInstalledCount: candidates.length,
    totalCatalogChars,
    estimatedTokens,
    budgetTokens,
    ratio: Math.round(rawRatio * 10_000) / 10_000,
    status,
  }
}

/**
 * Tokenize a routing description into lowercase Latin words (without stopwords) and CJK bigrams.
 * @param text - Raw routing description.
 * @returns Distinct normalized comparison terms.
 */
export function tokenizeDescription(text: string): Set<string> {
  const terms = new Set<string>()
  const lower = text.toLowerCase()
  for (const match of lower.matchAll(/[a-z0-9]{2,}/g)) {
    const token = match[0]
    if (!STOPWORDS.has(token)) terms.add(token)
  }
  for (const match of lower.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const run = match[0]
    for (let index = 0; index + 1 < run.length; index += 1) {
      terms.add(run.slice(index, index + 2))
    }
  }
  return terms
}

/**
 * Flag pairs of active model-invocable skills whose descriptions exceed the Jaccard similarity threshold.
 * @param candidates - Managed and external skill candidates.
 * @param overlapThreshold - Inclusive similarity cutoff in `[0.1, 1]`.
 * @returns Overlapping skill pairs sorted descending by similarity.
 */
export function detectDescriptionOverlaps(
  candidates: readonly GovernanceSkillCandidate[],
  overlapThreshold: number,
): SkillDescriptionOverlap[] {
  const active = [...winningEnabledByName(candidates).values()]
    .filter(candidate => candidate.modelInvocable)
    .sort((left, right) => compareStrings(left.name, right.name))
  const tokenized = active.map(candidate => ({
    name: candidate.name,
    terms: tokenizeDescription(candidate.description),
  }))
  const overlaps: SkillDescriptionOverlap[] = []
  for (const [i, left] of tokenized.entries()) {
    for (const right of tokenized.slice(i + 1)) {
      const shared: string[] = []
      for (const term of left.terms) {
        if (right.terms.has(term)) shared.push(term)
      }
      const unionSize = left.terms.size + right.terms.size - shared.length
      if (unionSize === 0) continue
      const similarity = shared.length / unionSize
      if (similarity >= overlapThreshold) {
        overlaps.push({
          skillA: left.name,
          skillB: right.name,
          similarity: Math.round(similarity * 100) / 100,
          sharedTerms: shared.sort(compareStrings).slice(0, 6),
        })
      }
    }
  }
  return overlaps.sort((left, right) => (
    right.similarity - left.similarity
    || compareStrings(left.skillA, right.skillA)
    || compareStrings(left.skillB, right.skillB)
  ))
}

/** Copy optional scope and workspace target fields onto a recommendation object. */
function targetFields(candidate: GovernanceSkillCandidate): {
  readonly targetKind: 'managed' | 'external'
  readonly scope?: SkillScope
  readonly workspacePath?: string
} {
  return {
    targetKind: candidate.targetKind,
    ...candidate.scope === undefined ? {} : { scope: candidate.scope },
    ...candidate.workspacePath === undefined ? {} : { workspacePath: candidate.workspacePath },
  }
}

/**
 * Produce actionable stale-skill, routing-overlap, and multi-scope shadow recommendations.
 * @param input - Candidates, aggregated usage, detected overlaps, current time, and staleness threshold.
 * @returns Deterministically ordered governance recommendations.
 */
export function buildGovernanceRecommendations(
  input: BuildRecommendationsInput,
): SkillGovernanceRecommendation[] {
  const { candidates, usage, overlaps, now, staleAfterDays } = input
  const staleMs = staleAfterDays * DAY_MS
  const winners = winningEnabledByName(candidates)
  const recommendations: SkillGovernanceRecommendation[] = []

  for (const [name, candidate] of [...winners.entries()].sort(([left], [right]) => compareStrings(left, right))) {
    if (!candidate.modelInvocable) continue
    const stats = usage[name]
    const referenceTime = stats !== undefined && stats.lastUsedAt !== null
      ? stats.lastUsedAt
      : candidate.installedAt
    if (referenceTime !== undefined && now - referenceTime >= staleMs) {
      recommendations.push({
        id: `demote-stale:${candidate.targetKind}:${candidate.scope ?? 'external'}:${name}`,
        kind: 'demote-stale',
        skillName: name,
        ...targetFields(candidate),
        daysUnused: Math.floor((now - referenceTime) / DAY_MS),
        suggestedAction: 'demote-to-manual',
      })
    }
  }

  for (const pair of overlaps) {
    const statsA = usage[pair.skillA]
    const statsB = usage[pair.skillB]
    const countA = statsA?.totalCount ?? 0
    const countB = statsB?.totalCount ?? 0
    const lastA = statsA?.lastUsedAt ?? 0
    const lastB = statsB?.lastUsedAt ?? 0
    const demoteB = countB < countA || (countB === countA && lastB < lastA)
    const demotedName = demoteB ? pair.skillB : pair.skillA
    const keptName = demoteB ? pair.skillA : pair.skillB
    const target = winners.get(demotedName)
    if (target === undefined) continue
    recommendations.push({
      id: `resolve-overlap:${demotedName}:${keptName}`,
      kind: 'resolve-overlap',
      skillName: demotedName,
      relatedSkillName: keptName,
      ...targetFields(target),
      similarity: pair.similarity,
      sharedTerms: pair.sharedTerms,
      suggestedAction: 'demote-to-manual',
    })
  }

  const enabledGroups = new Map<string, GovernanceSkillCandidate[]>()
  for (const candidate of candidates) {
    if (!candidate.enabled) continue
    const group = enabledGroups.get(candidate.name)
    if (group === undefined) {
      enabledGroups.set(candidate.name, [candidate])
    } else {
      group.push(candidate)
    }
  }
  for (const [name, group] of [...enabledGroups.entries()].sort(([left], [right]) => compareStrings(left, right))) {
    if (group.length < 2) continue
    group.sort((left, right) => candidateRank(left) - candidateRank(right))
    const shadowed = group[group.length - 1] as GovernanceSkillCandidate
    const scopes = [...new Set(group.map(item => item.scope ?? item.sourceLabel ?? 'external'))]
    recommendations.push({
      id: `resolve-shadow:${name}`,
      kind: 'resolve-shadow',
      skillName: name,
      ...targetFields(shadowed),
      scopes,
      suggestedAction: 'disable',
    })
  }

  return recommendations
}
