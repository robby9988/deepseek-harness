/**
 * Two-phase recallable compaction transaction: off-surface concurrent
 * summarization, like-for-like inflation guard, and atomic left-to-right
 * commit with crash recovery.
 *
 * @module @deepseek-ai/dsh-compact-recallable/transaction
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  ManualCompactionError,
  compactCheckpointSource,
  extractKeywordLine,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import { createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { TokenMeasurement, TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { inspectCheckpointPrefix, planChunks } from './planner.ts'
import type { ChunkPlan, CommittedStubRef, PlannedSlice } from './planner.ts'
import type { RecallableCompactionState } from './projection.ts'
import {
  attachCheckpointFooter,
  buildCodeOnlyStubBody,
  summaryBlocksToText,
} from './summarizer.ts'
import type {
  StateSummarizationInput,
  StubSummarizationInput,
  SummaryResult,
} from './summarizer.ts'
import type { RecallChunkBudgets } from './types.ts'

/** In-process lock preventing overlapping compaction transactions on one Session. */
const activeCompactions = new WeakSet<Session>()

/** Dependencies injected by `RecallableCompactionEngine` into one pass. */
export interface PassDependencies {
  readonly meter: TokenMeter
  readonly sessionQuery: SessionQueryEngine
  readState(session: Session): RecallableCompactionState
  summarizeStub(input: StubSummarizationInput, agent: Agent, signal?: AbortSignal): Promise<SummaryResult>
  summarizeState(input: StateSummarizationInput, agent: Agent, signal?: AbortSignal): Promise<SummaryResult>
  recover(error: unknown, agent: Agent, sourceEventSeqs: readonly SessionSeq[], signal?: AbortSignal): boolean
  warn(message: string): void
}

/** Transaction lifecycle and planning controls for one compaction pass. */
export interface PassOptions {
  readonly owner: 'current-turn' | null
  readonly stability: 'whole-surface' | 'selected-span'
  readonly singleNodeState: boolean
  readonly allowDeferOnGuard: boolean
  readonly recoveryMode: boolean
  readonly budgets: RecallChunkBudgets
  readonly flush?: () => Promise<void>
  readonly sourceCommandId?: CommandId
}

/** Validated inclusive surface span entering a transaction. */
export interface SelectedPassRange {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly committedStubs: readonly CommittedStubRef[]
  readonly surfaceStateSeq: SessionSeq | null
}

interface PreparedPass {
  readonly range: SelectedPassRange
  readonly measurement: TokenMeasurement
  readonly selectedNodes: TokenMeasurement['nodes']
  readonly eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>
  readonly plan: ChunkPlan
  readonly passStartStateText: string | null
  readonly priorKeywordLines: readonly string[]
  readonly recentStubs: readonly string[]
}

interface StubOutcome {
  readonly slice: PlannedSlice
  readonly result: SummaryResult
}

interface TransactionFailure {
  readonly error: unknown
  readonly stage: 'summary' | 'commit'
}

class SurfaceChangedError extends Error {}

function extractEventText(event: SessionEvent | undefined): string | null {
  if (event === undefined) return null
  if (event.type === 'user/message') {
    const text = summaryBlocksToText(event.data.content)
    return text.length > 0 ? text : null
  }
  if (event.type === 'compaction/summary') {
    const text = summaryBlocksToText(event.data.summary)
    return text.length > 0 ? text : null
  }
  return null
}

function stripTrailingFooter(text: string): string {
  const trimmed = text.trimEnd()
  const idx = trimmed.lastIndexOf('\n')
  if (idx === -1) return trimmed
  const lastLine = trimmed.slice(idx + 1)
  if (lastLine.startsWith('[checkpoint c') || lastLine.startsWith('[state checkpoint c')) {
    return trimmed.slice(0, idx).trimEnd()
  }
  return trimmed
}

/**
 * Check whether an unmatched `compaction/start` blocks new work.
 * Permits entry for stale starts preceding a newer `session/end-seed` and for
 * explicit crash-recovery passes when no in-process transaction is active.
 * @param session - target session.
 * @param state - projected compaction state.
 * @param recoveryMode - whether this pass is recovering from an incomplete commit.
 * @param stage - operation label for diagnostics.
 */
export function assertCompactionAvailable(
  session: Session,
  state: RecallableCompactionState,
  recoveryMode: boolean,
  stage: string,
): void {
  if (activeCompactions.has(session)) {
    throw new ManualCompactionError('busy', `${stage}: compaction already in progress`)
  }
  const unmatched = state.unmatchedCompaction
  if (unmatched === null) return
  const staleBySeed = state.latestEndSeedSeq !== null && state.latestEndSeedSeq > unmatched.seq
  if (staleBySeed || recoveryMode) return
  throw new ManualCompactionError(
    'busy',
    `${stage}: compaction already in progress; the session compaction lock is already active`,
  )
}

/**
 * Validate an explicit inclusive surface range for `compactRegion`.
 * @param session - target session.
 * @param state - projected compaction state supplying `systemHeadSeq`.
 * @param start - inclusive first surface-node seq.
 * @param end - inclusive last surface-node seq.
 * @returns validated selection metadata.
 */
export function validateSelectedRange(
  session: Session,
  state: RecallableCompactionState,
  start: SessionSeq,
  end: SessionSeq,
): SelectedPassRange {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
  if (startIdx > endIdx) {
    throw new Error(
      `compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`,
    )
  }
  if (startIdx === 0 && state.systemHeadSeq !== null && nodes[0] === state.systemHeadSeq) {
    throw new Error('compactRegion: the selected range includes the protected initial system message')
  }
  const startSeq = nodes[startIdx]
  const endSeq = nodes[endIdx]
  /* v8 ignore next -- validated indices guarantee both nodes exist. */
  if (startSeq === undefined || endSeq === undefined) {
    throw new Error('compactRegion: selected range bounds are missing')
  }
  if (!toolPairingBalancedBefore(session, startSeq)) {
    throw new Error(`compactRegion: start seq ${start} is not a balanced boundary`)
  }
  if (!toolPairingBalancedAfter(session, endSeq)) {
    throw new Error(`compactRegion: end seq ${end} is not a balanced boundary`)
  }
  const prefix = inspectCheckpointPrefix(nodes, state)
  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
    committedStubs: prefix.committedStubs,
    surfaceStateSeq: prefix.surfaceStateSeq,
  }
}

function makeCodeOnlyResult(
  reason: 'recall-only' | 'fallback' | 'state-only',
  slice: PlannedSlice,
): StubOutcome {
  const body = buildCodeOnlyStubBody(reason, { start: slice.start, end: slice.end })
  return {
    slice,
    result: {
      summary: [{ type: 'text', text: body }],
      provider: 'code',
      model: 'code-only',
    },
  }
}

function collectEventsForSeqs(
  eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  seqs: readonly SessionSeq[],
  excludeSeq: SessionSeq | null,
): SessionEvent[] {
  const events: SessionEvent[] = []
  for (const seq of seqs) {
    if (seq === excludeSeq) continue
    const event = eventsBySeq.get(seq)
    if (event !== undefined) events.push(event)
  }
  return events
}

async function preparePass(
  deps: PassDependencies,
  session: Session,
  range: SelectedPassRange,
  state: RecallableCompactionState,
  options: PassOptions,
): Promise<PreparedPass> {
  const measurement = deps.meter.measure(session)
  const selectedNodes = measurement.nodes.slice(range.startIdx, range.endIdx + 1)
  if (selectedNodes.length !== range.shadowedSeqs.length
    || selectedNodes.some((node, index) => node.seq !== range.shadowedSeqs[index])) {
    throw new SurfaceChangedError('compact-recallable: selected surface changed before summarization began')
  }
  const snapshot = await deps.sessionQuery.readSession(session.id)
  const eventsBySeq = new Map<SessionSeq, SessionEvent>(snapshot.events.map(event => [event.seq, event]))

  // Read pass-start state merge base from surface node first; fall back to latest logged state summary on crash recovery.
  let passStartStateText: string | null = null
  if (range.surfaceStateSeq !== null) {
    const raw = extractEventText(eventsBySeq.get(range.surfaceStateSeq))
    passStartStateText = raw === null ? null : stripTrailingFooter(raw)
  } else if (state.latestStateSummarySeq !== null) {
    passStartStateText = extractEventText(eventsBySeq.get(SessionSeq(state.latestStateSummarySeq)))
  }

  const priorKeywordLines: string[] = []
  const committedStubTexts: string[] = []
  for (const stub of range.committedStubs) {
    const raw = extractEventText(eventsBySeq.get(stub.seq))
    if (raw === null) continue
    const text = stripTrailingFooter(raw)
    committedStubTexts.push(text)
    const keywordLine = extractKeywordLine(text)
    if (keywordLine !== null) priorKeywordLines.push(keywordLine)
  }
  const recentCount = options.budgets.recentStubsContext
  const recentStubs = recentCount === 0 ? [] : committedStubTexts.slice(-recentCount)

  const plan: ChunkPlan = options.singleNodeState
    ? {
      stubChunks: [],
      stateSlice: {
        start: range.start,
        end: range.end,
        startIdx: range.startIdx,
        endIdx: range.endIdx,
        shadowedSeqs: range.shadowedSeqs,
        shadowedTokenCount: selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
        shadowedRouteTokenCount: selectedNodes.reduce((sum, node) => sum + node.tokens, 0),
        codeOnly: false,
      },
    }
    : planChunks(session, range, measurement, state, eventsBySeq, options.budgets.chunkTokens)

  return {
    range,
    measurement,
    selectedNodes,
    eventsBySeq,
    plan,
    passStartStateText,
    priorKeywordLines,
    recentStubs,
  }
}

function assertStable(
  deps: PassDependencies,
  session: Session,
  prepared: PreparedPass,
  stability: PassOptions['stability'],
): void {
  if (stability === 'whole-surface') {
    const current = deps.meter.measure(session)
    if (!isDeepStrictEqual(current.nodes, prepared.measurement.nodes)) {
      throw new SurfaceChangedError('compact-recallable: session surface changed during summarization')
    }
    return
  }
  let current: SelectedPassRange
  try {
    current = validateSelectedRange(session, deps.readState(session), prepared.range.start, prepared.range.end)
  } catch (error: unknown) {
    throw new SurfaceChangedError('compact-recallable: selected span is no longer valid', { cause: error })
  }
  if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.range.shadowedSeqs])) {
    throw new SurfaceChangedError('compact-recallable: selected span changed during summarization')
  }
  const measured = deps.meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1)
  if (!isDeepStrictEqual(measured, prepared.selectedNodes)) {
    throw new SurfaceChangedError('compact-recallable: selected span was rewritten during summarization')
  }
}

function buildCheckpointUserMessage(
  kind: 'stub' | 'state',
  summary: readonly ContentBlock[],
  summarySeq: SessionSeq,
  range: { start: SessionSeq; end: SessionSeq },
  compactionId: CompactionId,
  sourceCommandId?: CommandId,
): UserMessage {
  const body = summaryBlocksToText(summary)
  const text = attachCheckpointFooter(kind, body, summarySeq, range)
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: compactCheckpointSource(compactionId, sourceCommandId),
  })
}

function appendCheckpointReplacement(
  session: Session,
  startEvent: SessionEvent<'compaction/start'>,
  kind: 'stub' | 'state',
  slice: PlannedSlice,
  result: SummaryResult,
): SessionEvent<'compaction/summary'> {
  const callRecord = result.llmStreamCall === true
    ? { rawOutput: result.rawOutput, llmStreamCall: true as const }
    : result.rawOutput === undefined ? {} : { rawOutput: result.rawOutput }
  const summaryEvent = session.append('compaction/summary', {
    compactionId: startEvent.data.compactionId,
    ...startEvent.data.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId },
    summary: [...result.summary],
    ...callRecord,
    shadowedRange: { start: slice.start, end: slice.end },
    shadowedSeqs: [...slice.shadowedSeqs],
    shadowedTokenCount: slice.shadowedTokenCount,
    provider: result.provider,
    model: result.model,
    ...result.maxTokens === undefined ? {} : { maxTokens: result.maxTokens },
    ...result.usage === undefined ? {} : { usage: result.usage },
  })
  const message = buildCheckpointUserMessage(
    kind,
    result.summary,
    summaryEvent.seq,
    { start: slice.start, end: slice.end },
    startEvent.data.compactionId,
    startEvent.data.sourceCommandId,
  )
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: slice.start, endSeq: slice.end },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...slice.shadowedSeqs],
  })
  return summaryEvent
}

function throwManualFailure(failure: TransactionFailure): never {
  if (failure.stage === 'commit') {
    throw new ManualCompactionError('commit', 'manual compaction did not commit cleanly', { cause: failure.error })
  }
  if (failure.error instanceof SurfaceChangedError) {
    throw new ManualCompactionError('changed', 'the compacted history changed during manual compaction', { cause: failure.error })
  }
  throw new ManualCompactionError('summary', 'manual compaction could not produce a smaller summary', { cause: failure.error })
}

/**
 * Execute one full two-phase recallable compaction pass over a validated range.
 * @param deps - meter, sessionQuery, projection reader, summarizers, and recovery hook.
 * @param session - target session whose surface is rewritten.
 * @param range - validated inclusive compactable range.
 * @param agent - owner agent forwarded to summarization calls.
 * @param options - lifecycle, stability, guard, recovery, and budget options.
 * @param signal - optional cancellation signal.
 * @returns committed result, or `null` when automatic inflation guard deferred the pass.
 */
export async function runRecallableCompactionPass(
  deps: PassDependencies,
  session: Session,
  range: SelectedPassRange,
  agent: Agent,
  options: PassOptions,
  signal?: AbortSignal,
): Promise<CompactionResult | null> {
  if (options.owner === null) signal?.throwIfAborted()
  const state = deps.readState(session)
  assertCompactionAvailable(session, state, options.recoveryMode, 'compact-recallable')

  let owner: number | null
  if (options.owner === null) {
    if (state.openTurn !== null) {
      throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
    }
    owner = null
  } else {
    if (state.openTurn === null) {
      throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
    }
    owner = state.openTurn
  }

  activeCompactions.add(session)
  try {
    // Close any orphaned start left by a simulated mid-commit crash before opening the recovery bracket.
    const unmatched = state.unmatchedCompaction
    const staleBySeed = unmatched !== null && state.latestEndSeedSeq !== null && state.latestEndSeedSeq > unmatched.seq
    if (options.recoveryMode && unmatched !== null && !staleBySeed) {
      session.append('compaction/end', {
        compactionId: brandString<CompactionId>(unmatched.compactionId),
        ...unmatched.sourceCommandId === undefined
          ? {}
          : { sourceCommandId: brandString<CommandId>(unmatched.sourceCommandId) },
        turn: unmatched.turn,
        error: 'recovered orphaned compaction',
      })
    }

    const compactionId = brandString<CompactionId>(randomUUID())
    const lifecycle = {
      compactionId,
      ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
      turn: owner,
    }
    const startEvent = session.append('compaction/start', lifecycle)

    let failure: TransactionFailure | undefined
    let flushFailure: unknown
    let result: CompactionResult | null = null
    let closed = false
    let closing = false
    let stage: TransactionFailure['stage'] = 'summary'

    try {
      let prepared = await preparePass(deps, session, range, deps.readState(session), options)
      signal?.throwIfAborted()

      const stubPromises = prepared.plan.stubChunks.map(async (slice): Promise<StubOutcome> => {
        if (slice.codeOnly) {
          /* v8 ignore next -- makeSlice always sets codeOnlyReason whenever codeOnly is true. */
          return makeCodeOnlyResult(slice.codeOnlyReason ?? 'recall-only', slice)
        }
        const chunkEvents = collectEventsForSeqs(prepared.eventsBySeq, slice.shadowedSeqs, prepared.range.surfaceStateSeq)
        try {
          const stubResult = await deps.summarizeStub({
            passStartStateText: prepared.passStartStateText,
            priorKeywordLines: prepared.priorKeywordLines,
            recentStubs: prepared.recentStubs,
            chunkEvents,
          }, agent, signal)
          return { slice, result: stubResult }
        } catch (error: unknown) {
          if (signal?.aborted === true) throw error
          const msg = error instanceof Error ? error.message : String(error)
          deps.warn(`stub summarization failed for #${slice.start}-#${slice.end}: ${msg}; degrading to code-only pointer stub`)
          return makeCodeOnlyResult('fallback', slice)
        }
      })

      const initialStatePromise: Promise<{ ok: true; value: SummaryResult } | { ok: false; error: unknown }> = deps
        .summarizeState({
          priorStateText: prepared.passStartStateText,
          staledEvents: collectEventsForSeqs(prepared.eventsBySeq, prepared.range.shadowedSeqs, prepared.range.surfaceStateSeq),
        }, agent, signal)
        .then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )

      const [stubOutcomes, firstStateAttempt] = await Promise.all([
        Promise.all(stubPromises),
        initialStatePromise,
      ])

      let stateResult: SummaryResult
      if (firstStateAttempt.ok) {
        stateResult = firstStateAttempt.value
      } else {
        let pendingError: unknown = firstStateAttempt.error
        for (;;) {
          if (signal?.aborted === true) throw pendingError
          assertStable(deps, session, prepared, options.stability)
          if (!deps.recover(pendingError, agent, prepared.range.shadowedSeqs, signal)) throw pendingError
          prepared = await preparePass(deps, session, range, deps.readState(session), options)
          signal?.throwIfAborted()
          try {
            stateResult = await deps.summarizeState({
              priorStateText: prepared.passStartStateText,
              staledEvents: collectEventsForSeqs(
                prepared.eventsBySeq,
                prepared.range.shadowedSeqs,
                prepared.range.surfaceStateSeq,
              ),
            }, agent, signal)
            break
          } catch (retryError: unknown) {
            pendingError = retryError
          }
        }
      }

      if (options.owner === null) signal?.throwIfAborted()
      assertStable(deps, session, prepared, options.stability)

      // Like-for-like inflation guard comparing candidate replacement nodes against replaced route tokens.
      if (!options.recoveryMode) {
        const replacedRouteTokens = prepared.selectedNodes.reduce((sum, node) => sum + node.tokens, 0)
        let newTotalTokens = 0
        for (let i = 0; i < stubOutcomes.length; i += 1) {
          const outcome = stubOutcomes[i]
          /* v8 ignore next -- index stays within stubOutcomes bounds. */
          if (outcome === undefined) continue
          const predictedSeq = SessionSeq(startEvent.seq + 1 + i * 2)
          const candidate = buildCheckpointUserMessage(
            'stub',
            outcome.result.summary,
            predictedSeq,
            { start: outcome.slice.start, end: outcome.slice.end },
            compactionId,
            options.sourceCommandId,
          )
          newTotalTokens += deps.meter.estimateMessage(candidate)
        }
        const predictedStateSeq = SessionSeq(startEvent.seq + 1 + stubOutcomes.length * 2)
        const stateCandidate = buildCheckpointUserMessage(
          'state',
          stateResult.summary,
          predictedStateSeq,
          { start: prepared.plan.stateSlice.start, end: prepared.plan.stateSlice.end },
          compactionId,
          options.sourceCommandId,
        )
        newTotalTokens += deps.meter.estimateMessage(stateCandidate)

        if (newTotalTokens >= replacedRouteTokens) {
          const guardMessage =
            `summary is not smaller than the shadowed content (${newTotalTokens} estimated tokens >= ${replacedRouteTokens})`
          if (options.allowDeferOnGuard) {
            closing = true
            session.append('compaction/end', { ...lifecycle, error: `inflation guard deferred: ${guardMessage}` })
            closed = true
            result = null
          } else {
            throw new Error(guardMessage)
          }
        }
      }

      // Phase 2: atomic synchronous left-to-right commit (stubs first, state last).
      if (!closed) {
        stage = 'commit'
        for (const outcome of stubOutcomes) {
          appendCheckpointReplacement(session, startEvent, 'stub', outcome.slice, outcome.result)
        }
        const stateSummaryEvent = appendCheckpointReplacement(
          session,
          startEvent,
          'state',
          prepared.plan.stateSlice,
          stateResult,
        )
        closing = true
        const endEvent = session.append('compaction/end', lifecycle)
        closed = true
        const totalShadowedTokens = prepared.selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
        result = {
          compactionId,
          ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
          startSeq: startEvent.seq,
          summarySeq: stateSummaryEvent.seq,
          endSeq: endEvent.seq,
          summary: [...stateResult.summary],
          shadowedRange: { start: prepared.range.start, end: prepared.range.end },
          shadowedSeqs: [...prepared.range.shadowedSeqs],
          shadowedTokenCount: totalShadowedTokens,
        }
      }
    } catch (error: unknown) {
      failure = { error, stage: closing ? 'commit' : stage }
      if (!closing) {
        closing = true
        try {
          session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
          closed = true
        } catch (closeError: unknown) {
          failure = { error: closeError, stage: 'commit' }
        }
      }
    }

    if (closed && options.flush !== undefined) {
      try {
        await options.flush()
      } catch (error: unknown) {
        flushFailure = error
      }
    }

    if (options.owner === null) signal?.throwIfAborted()
    if (failure !== undefined) {
      if (options.owner === null) throwManualFailure(failure)
      throw failure.error
    }
    if (flushFailure !== undefined) {
      throw new ManualCompactionError(
        'persistence',
        'manual compaction durability checkpoint failed',
        { cause: flushFailure },
      )
    }
    return result
  } finally {
    activeCompactions.delete(session)
  }
}
