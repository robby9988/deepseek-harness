/**
 * Pure Muse entropy governance rules: anti-noise filtering, dual-track
 * auto-admission classification, and zero-hit decay eligibility.
 *
 * @module @deepseek-ai/dsh-memory/governance
 */

import type { MemoryEntry, MemoryExtractedCandidate } from './types.ts'

const MS_PER_DAY = 86_400_000
const MIN_CONTENT_CHARS = 16

const NOISE_PATTERNS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /\b(?:localhost|127\.0\.0\.1):\d{2,5}\b|\bEADDRINUSE\b/i, reason: 'contains transient local port or address dump' },
  { pattern: /\bsession[_-]?id\s*[:=]\s*[\w-]{6,}/i, reason: 'contains transient session identifier dump' },
  { pattern: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.*(?:Error:|at\s+\S+\s*\(|stderr)/s, reason: 'contains timestamped error dump' },
  { pattern: /^(?:commit\s+[0-9a-f]{7,40}|Author:|Date:)/im, reason: 'contains raw git commit log trivia' },
  { pattern: /^[0-9a-f]{7,40}\s+(?:feat|fix|chore|refactor|docs|test)\b/im, reason: 'contains raw git commit log trivia' },
  { pattern: /^(?:todo|wip|temp|tmp|note to self|working on|in progress|currently running|next step)[:\s]/i, reason: 'looks like a temporary progress note' },
]

/** Verdict returned by {@link evaluateNoiseAdmission}. */
export type NoiseAdmissionDecision =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string }

/** Options controlling noise filtering during admission. */
export interface NoiseAdmissionOptions {
  /** Apply transient-noise regexes (ports, timestamps, commit logs, temp notes); defaults to `true`. */
  readonly strictNoisePatterns?: boolean
}

/**
 * Deterministic hard filter rejecting empty, too-short, or (when strict) transient noise entries.
 * @param candidate - title, summary, and Markdown body proposed for persistence.
 * @param options - optional strictness override; explicit writes pass `{ strictNoisePatterns: false }`.
 * @returns acceptance verdict with a concrete rejection reason when denied.
 */
export function evaluateNoiseAdmission(
  candidate: Pick<MemoryExtractedCandidate, 'title' | 'summary' | 'content'>,
  options?: NoiseAdmissionOptions,
): NoiseAdmissionDecision {
  const title = candidate.title.trim()
  const summary = candidate.summary.trim()
  const content = candidate.content.trim()
  if (title.length === 0) return { accepted: false, reason: 'title must not be empty' }
  if (summary.length === 0) return { accepted: false, reason: 'summary must not be empty' }
  if (content.length < MIN_CONTENT_CHARS) {
    return { accepted: false, reason: `content must be at least ${String(MIN_CONTENT_CHARS)} non-whitespace characters` }
  }
  if (options?.strictNoisePatterns === false) return { accepted: true }
  const combined = `${title}\n${summary}\n${content}`
  for (const rule of NOISE_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return { accepted: false, reason: rule.reason }
    }
  }
  return { accepted: true }
}

/**
 * Map an auto-extracted candidate's kind and confidence to its admission track.
 * High-confidence `feedback` and `user` memories enter `active` with `auto-high`;
 * all other auto-extracted entries enter `candidate` quarantine with `auto-low`.
 * @param candidate - extracted candidate category and confidence.
 * @returns origin and initial lifecycle state.
 */
export function classifyAutoAdmission(
  candidate: Pick<MemoryExtractedCandidate, 'kind' | 'confidence'>,
): { readonly origin: 'auto-high' | 'auto-low'; readonly state: 'active' | 'candidate' } {
  if (candidate.confidence === 'high' && (candidate.kind === 'feedback' || candidate.kind === 'user')) {
    return { origin: 'auto-high', state: 'active' }
  }
  return { origin: 'auto-low', state: 'candidate' }
}

/**
 * Test whether an entry qualifies for zero-hit archival decay.
 * @param entry - entry fields governing retention.
 * @param nowMs - current Unix epoch milliseconds.
 * @param archiveAfterDays - inactivity window in days before zero-hit unpinned entries archive.
 * @returns `true` iff the entry is active, unpinned, has zero hits, and has aged past `archiveAfterDays`.
 */
export function isEligibleForDecay(
  entry: Pick<MemoryEntry, 'state' | 'pinned' | 'hitCount' | 'lastHitAt' | 'createdAt'>,
  nowMs: number,
  archiveAfterDays: number,
): boolean {
  return entry.state === 'active'
    && !entry.pinned
    && entry.hitCount === 0
    && (nowMs - Math.max(entry.lastHitAt ?? 0, entry.createdAt)) >= archiveAfterDays * MS_PER_DAY
}
