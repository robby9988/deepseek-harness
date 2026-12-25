/**
 * Host-only incremental Session projection tracking open turn, lock state,
 * answered route, system head, turn boundaries, and checkpoint classifications
 * without synchronous event-log reads.
 *
 * @module @deepseek-ai/dsh-compact-recallable/projection
 */

import { z } from 'zod'
import {
  extractKeywordLine,
  isCompactCheckpointSource,
  parseCheckpointFooter,
} from '@deepseek-ai/dsh-compaction'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SurfaceEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Checkpoint classification tracked per summary and replacement event. */
export type TrackedCheckpointKind = 'stub' | 'state' | 'legacy'

/** Compact metadata recorded for one committed `compaction/summary` event. */
export interface CheckpointRecord {
  readonly kind: TrackedCheckpointKind
  readonly summarySeq: number
  readonly startSeq: number
  readonly endSeq: number
  readonly replacementSeq: number | null
  readonly keywordLine: string | null
}

/** Compact metadata recorded for one replacement `user/message` checkpoint node. */
export interface ReplacementCheckpointRecord {
  readonly kind: TrackedCheckpointKind
  readonly summarySeq: number
}

/** Metadata of an unmatched `compaction/start` marker. */
export interface UnmatchedCompactionStart {
  readonly seq: number
  readonly compactionId: string
  readonly turn: number | null
  readonly sourceCommandId?: string
}

/** Full synchronous compaction state projected incrementally from the session log. */
export interface RecallableCompactionState {
  readonly openTurn: number | null
  readonly unmatchedCompaction: UnmatchedCompactionStart | null
  readonly latestEndSeedSeq: number | null
  readonly answeredRoute: { readonly provider: string; readonly model: string } | null
  readonly hasSurfaceEvent: boolean
  readonly systemHeadSeq: number | null
  readonly pendingTurnStart: boolean
  readonly turnStartSeqs: readonly number[]
  readonly pendingSummarySeq: number | null
  readonly pendingShadowedSeqs: Readonly<Record<string, readonly number[]>>
  readonly latestStateSummarySeq: number | null
  readonly checkpoints: Readonly<Record<string, CheckpointRecord>>
  readonly replacementCheckpoints: Readonly<Record<string, ReplacementCheckpointRecord>>
}

const checkpointKindSchema = z.enum(['stub', 'state', 'legacy'])

const recallableStateSchema: z.ZodType<RecallableCompactionState> = z.object({
  openTurn: z.number().int().nullable(),
  unmatchedCompaction: z.object({
    seq: z.number().int().nonnegative(),
    compactionId: z.string(),
    turn: z.number().int().nullable(),
    sourceCommandId: z.string().optional(),
  }).strict().nullable(),
  latestEndSeedSeq: z.number().int().nonnegative().nullable(),
  answeredRoute: z.object({
    provider: z.string(),
    model: z.string(),
  }).strict().nullable(),
  hasSurfaceEvent: z.boolean(),
  systemHeadSeq: z.number().int().nonnegative().nullable(),
  pendingTurnStart: z.boolean(),
  turnStartSeqs: z.array(z.number().int().nonnegative()),
  pendingSummarySeq: z.number().int().nonnegative().nullable(),
  pendingShadowedSeqs: z.record(z.string(), z.array(z.number().int().nonnegative())),
  latestStateSummarySeq: z.number().int().nonnegative().nullable(),
  checkpoints: z.record(z.string(), z.object({
    kind: checkpointKindSchema,
    summarySeq: z.number().int().nonnegative(),
    startSeq: z.number().int().nonnegative(),
    endSeq: z.number().int().nonnegative(),
    replacementSeq: z.number().int().nonnegative().nullable(),
    keywordLine: z.string().nullable(),
  }).strict()),
  replacementCheckpoints: z.record(z.string(), z.object({
    kind: checkpointKindSchema,
    summarySeq: z.number().int().nonnegative(),
  }).strict()),
}).strict() as z.ZodType<RecallableCompactionState>

function extractMessageText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function initialState(): RecallableCompactionState {
  return {
    openTurn: null,
    unmatchedCompaction: null,
    latestEndSeedSeq: null,
    answeredRoute: null,
    hasSurfaceEvent: false,
    systemHeadSeq: null,
    pendingTurnStart: false,
    turnStartSeqs: [],
    pendingSummarySeq: null,
    pendingShadowedSeqs: {},
    latestStateSummarySeq: null,
    checkpoints: {},
    replacementCheckpoints: {},
  }
}

/** Update surface-head and turn-start tracking for any surface event. */
function applySurfaceTracking(
  state: RecallableCompactionState,
  event: SurfaceEvent,
): {
  changed: boolean
  hasSurfaceEvent: boolean
  systemHeadSeq: number | null
  pendingTurnStart: boolean
  turnStartSeqs: readonly number[]
} {
  let changed = false
  let hasSurfaceEvent = state.hasSurfaceEvent
  let systemHeadSeq = state.systemHeadSeq
  let pendingTurnStart = state.pendingTurnStart
  let turnStartSeqs = state.turnStartSeqs

  if (!hasSurfaceEvent && event.surfaceOp === 'append') {
    hasSurfaceEvent = true
    systemHeadSeq = event.type === 'system/message' ? event.seq : null
    changed = true
  } else if (
    event.surfaceOp !== 'append'
    && systemHeadSeq !== null
    && event.surfaceOp.startSeq === systemHeadSeq
    && event.surfaceOp.endSeq === systemHeadSeq
  ) {
    systemHeadSeq = event.type === 'system/message' ? event.seq : null
    changed = true
  }
  if (pendingTurnStart && event.surfaceOp === 'append' && event.type !== 'system/message') {
    pendingTurnStart = false
    turnStartSeqs = [...turnStartSeqs, event.seq]
    changed = true
  }
  return { changed, hasSurfaceEvent, systemHeadSeq, pendingTurnStart, turnStartSeqs }
}

/**
 * Private projection folding all metadata needed synchronously by
 * `RecallableCompactionEngine` without deprecated log reads.
 */
export const recallableCompactionProjectionDefinition = {
  key: 'recallableCompaction',
  stateVersion: 1,
  stateSchema: recallableStateSchema,
  init: (): RecallableCompactionState => initialState(),
  apply: (state, event): RecallableCompactionState => {
    switch (event.type) {
      case 'session/end-seed':
        return { ...state, latestEndSeedSeq: event.seq }
      case 'compaction/start':
        return {
          ...state,
          unmatchedCompaction: {
            seq: event.seq,
            compactionId: event.data.compactionId,
            turn: event.data.turn,
            ...event.data.sourceCommandId === undefined ? {} : { sourceCommandId: event.data.sourceCommandId },
          },
          pendingSummarySeq: null,
          pendingShadowedSeqs: {},
        }
      case 'compaction/end':
        return {
          ...state,
          unmatchedCompaction: null,
          pendingSummarySeq: null,
          pendingShadowedSeqs: {},
        }
      case 'compaction/summary': {
        const key = String(event.seq)
        return {
          ...state,
          pendingSummarySeq: event.seq,
          pendingShadowedSeqs: {
            ...state.pendingShadowedSeqs,
            [key]: [...event.data.shadowedSeqs],
          },
          checkpoints: {
            ...state.checkpoints,
            [key]: {
              kind: 'legacy',
              summarySeq: event.seq,
              startSeq: event.data.shadowedRange.start,
              endSeq: event.data.shadowedRange.end,
              replacementSeq: null,
              keywordLine: null,
            },
          },
        }
      }
      case 'turn/start':
        return { ...state, openTurn: event.data.turn, pendingTurnStart: true }
      case 'turn/end':
        return { ...state, openTurn: null, pendingTurnStart: false }
      case 'assistant/message': {
        const surface = applySurfaceTracking(state, event)
        const { provider, model } = event.data.message.source
        const routeChanged = state.answeredRoute?.provider !== provider || state.answeredRoute.model !== model
        if (!surface.changed && !routeChanged) return state
        return {
          ...state,
          hasSurfaceEvent: surface.hasSurfaceEvent,
          systemHeadSeq: surface.systemHeadSeq,
          pendingTurnStart: surface.pendingTurnStart,
          turnStartSeqs: surface.turnStartSeqs,
          answeredRoute: routeChanged ? { provider, model } : state.answeredRoute,
        }
      }
      case 'user/message': {
        const surface = applySurfaceTracking(state, event)
        if (!isCompactCheckpointSource(event.data.source)) {
          if (!surface.changed) return state
          return {
            ...state,
            hasSurfaceEvent: surface.hasSurfaceEvent,
            systemHeadSeq: surface.systemHeadSeq,
            pendingTurnStart: surface.pendingTurnStart,
            turnStartSeqs: surface.turnStartSeqs,
          }
        }
        const text = extractMessageText(event.data.content)
        const footer = parseCheckpointFooter(text)
        let checkpoints: Record<string, CheckpointRecord> = { ...state.checkpoints }
        let replacementCheckpoints: Record<string, ReplacementCheckpointRecord> = { ...state.replacementCheckpoints }
        let pendingShadowedSeqs: Record<string, readonly number[]> = { ...state.pendingShadowedSeqs }
        let latestStateSummarySeq = state.latestStateSummarySeq
        let turnStartSeqs = surface.turnStartSeqs
        const pruneShadowed = (summaryKey: string): void => {
          const shadowed = pendingShadowedSeqs[summaryKey]
          if (shadowed === undefined) return
          pendingShadowedSeqs = Object.fromEntries(
            Object.entries(pendingShadowedSeqs).filter(([k]) => k !== summaryKey),
          )
          const shadowedSet = new Set<number>(shadowed)
          turnStartSeqs = turnStartSeqs.filter(seq => !shadowedSet.has(seq))
          checkpoints = Object.fromEntries(
            Object.entries(checkpoints).filter(
              ([, record]) => record.replacementSeq === null || !shadowedSet.has(record.replacementSeq),
            ),
          )
          replacementCheckpoints = Object.fromEntries(
            Object.entries(replacementCheckpoints).filter(([repKey]) => !shadowedSet.has(Number(repKey))),
          )
        }

        if (footer !== null) {
          const key = String(footer.summarySeq)
          const existing = checkpoints[key]
          pruneShadowed(key)
          const startSeq = existing?.startSeq ?? footer.startSeq
          const endSeq = existing?.endSeq ?? footer.endSeq
          const keywordLine = footer.kind === 'stub' ? extractKeywordLine(text) : null
          checkpoints[key] = {
            kind: footer.kind,
            summarySeq: footer.summarySeq,
            startSeq,
            endSeq,
            replacementSeq: event.seq,
            keywordLine,
          }
          replacementCheckpoints[String(event.seq)] = {
            kind: footer.kind,
            summarySeq: footer.summarySeq,
          }
          if (footer.kind === 'state') {
            latestStateSummarySeq = footer.summarySeq
          }
        } else {
          const linkedSeq = state.pendingSummarySeq
          const summarySeq = linkedSeq ?? event.seq
          if (linkedSeq !== null) {
            const key = String(linkedSeq)
            const existing = checkpoints[key]
            pruneShadowed(key)
            if (existing !== undefined) {
              checkpoints[key] = {
                ...existing,
                kind: 'legacy',
                replacementSeq: event.seq,
              }
            }
            latestStateSummarySeq = linkedSeq
          }
          replacementCheckpoints[String(event.seq)] = {
            kind: 'legacy',
            summarySeq,
          }
        }

        return {
          ...state,
          hasSurfaceEvent: surface.hasSurfaceEvent,
          systemHeadSeq: surface.systemHeadSeq,
          pendingTurnStart: surface.pendingTurnStart,
          turnStartSeqs,
          pendingSummarySeq: null,
          pendingShadowedSeqs,
          latestStateSummarySeq,
          checkpoints,
          replacementCheckpoints,
        }
      }
      case 'system/message':
      case 'developer/message':
      case 'tool/result': {
        const surface = applySurfaceTracking(state, event)
        if (!surface.changed) return state
        return {
          ...state,
          hasSurfaceEvent: surface.hasSurfaceEvent,
          systemHeadSeq: surface.systemHeadSeq,
          pendingTurnStart: surface.pendingTurnStart,
          turnStartSeqs: surface.turnStartSeqs,
        }
      }
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'recallableCompaction', RecallableCompactionState>
