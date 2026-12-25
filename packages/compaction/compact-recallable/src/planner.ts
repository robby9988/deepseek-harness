/**
 * Frozen-aware range selection, balanced chunk planning, and recall-only chunk
 * detection for recallable compaction.
 *
 * @module @deepseek-ai/dsh-compact-recallable/planner
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'
import type { RecallableCompactionState } from './projection.ts'

const RECALL_TOOL_NAMES: ReadonlySet<string> = new Set(['history_read', 'history_search'])

/** One committed frozen stub currently occupying the surface prefix. */
export interface CommittedStubRef {
  readonly seq: SessionSeq
  readonly summarySeq: number
}

/** Prefix inspection result for the current surface. */
export interface CheckpointPrefixInfo {
  readonly firstIdx: number
  readonly compactableStartIdx: number
  readonly committedStubs: readonly CommittedStubRef[]
  readonly surfaceStateSeq: SessionSeq | null
  readonly hasCommittedStubWithoutState: boolean
}

/** Selected compactable span strictly after all committed frozen stubs. */
export interface RecallableRangeSelection {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly committedStubs: readonly CommittedStubRef[]
  readonly surfaceStateSeq: SessionSeq | null
}

/** One contiguous balanced slice scheduled for replacement. */
export interface PlannedSlice {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly shadowedTokenCount: number
  readonly shadowedRouteTokenCount: number
  readonly codeOnly: boolean
  readonly codeOnlyReason?: 'recall-only' | 'state-only'
}

/** Full chunk plan: zero or more frozen stub chunks followed by one trailing state slice. */
export interface ChunkPlan {
  readonly stubChunks: readonly PlannedSlice[]
  readonly stateSlice: PlannedSlice
}

/**
 * Inspect the current surface prefix to locate the protected system head,
 * frozen index stubs, and any mutable state/legacy checkpoint awaiting fold.
 * @param surfaceNodes - current surface seqs in positional order.
 * @param state - projected recallable-compaction state.
 * @returns prefix boundaries and recovery signal.
 */
export function inspectCheckpointPrefix(
  surfaceNodes: readonly SessionSeq[],
  state: RecallableCompactionState,
): CheckpointPrefixInfo {
  if (surfaceNodes.length === 0) {
    return {
      firstIdx: 0,
      compactableStartIdx: 0,
      committedStubs: [],
      surfaceStateSeq: null,
      hasCommittedStubWithoutState: false,
    }
  }
  const headSeq = surfaceNodes[0]
  const firstIdx = state.systemHeadSeq !== null && headSeq === state.systemHeadSeq ? 1 : 0
  const committedStubs: CommittedStubRef[] = []
  let compactableStartIdx = firstIdx
  for (const [offset, seq] of surfaceNodes.slice(firstIdx).entries()) {
    const info = state.replacementCheckpoints[String(seq)]
    if (info?.kind === 'stub') {
      committedStubs.push({ seq, summarySeq: info.summarySeq })
      compactableStartIdx = firstIdx + offset + 1
    } else {
      break
    }
  }
  const nextSeq = surfaceNodes[compactableStartIdx]
  const nextInfo = nextSeq === undefined ? undefined : state.replacementCheckpoints[String(nextSeq)]
  const surfaceStateSeq = nextSeq !== undefined && nextInfo !== undefined && (nextInfo.kind === 'state' || nextInfo.kind === 'legacy')
    ? nextSeq
    : null
  return {
    firstIdx,
    compactableStartIdx,
    committedStubs,
    surfaceStateSeq,
    hasCommittedStubWithoutState: committedStubs.length > 0 && surfaceStateSeq === null,
  }
}

/**
 * Resolve the next compactable range strictly after the last committed frozen
 * stub while retaining a priced recent tail on a balanced tool boundary.
 * Any existing state or legacy checkpoint stays at the start of the range so
 * it folds into the first new chunk without a tombstone.
 * @param session - session supplying authoritative surface positions.
 * @param measurement - unified token-meter snapshot matching the surface.
 * @param retainTokens - minimum recent tail budget retained verbatim.
 * @param state - projected recallable-compaction state.
 * @returns inclusive compactable range and prefix metadata, or `null` when nothing is compactable.
 */
export function selectRecallableRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
  state: RecallableCompactionState,
): RecallableRangeSelection | null {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null
  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) {
    throw new Error('compact-recallable: token-meter surface does not match the current session surface')
  }

  const prefix = inspectCheckpointPrefix(surfaceNodes, state)
  if (prefix.compactableStartIdx >= pricedNodes.length) return null

  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    const node = pricedNodes[index]
    /* v8 ignore next -- index stays within pricedNodes bounds. */
    if (node === undefined) break
    accumulated += node.tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= prefix.compactableStartIdx) return null

  while (keepFromIdx > prefix.compactableStartIdx) {
    const seq = surfaceNodes[keepFromIdx]
    /* v8 ignore next -- keepFromIdx stays within surfaceNodes bounds. */
    if (seq === undefined) break
    if (toolPairingBalancedBefore(session, seq)) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= prefix.compactableStartIdx) return null

  const start = surfaceNodes[prefix.compactableStartIdx]
  const end = surfaceNodes[keepFromIdx - 1]
  /* v8 ignore next -- bounds checked above guarantee both nodes exist. */
  if (start === undefined || end === undefined) return null

  return {
    start,
    end,
    startIdx: prefix.compactableStartIdx,
    endIdx: keepFromIdx - 1,
    shadowedSeqs: surfaceNodes.slice(prefix.compactableStartIdx, keepFromIdx),
    committedStubs: prefix.committedStubs,
    surfaceStateSeq: prefix.surfaceStateSeq,
  }
}

/**
 * Determine whether a chunk's non-system conversation events consist solely
 * of `history_read`/`history_search` tool calls and their matching results.
 * @param eventsBySeq - log events indexed by sequence number.
 * @param shadowedSeqs - candidate chunk seqs in surface order.
 * @param excludeSeq - optional superseded state-checkpoint seq folded alongside the chunk.
 * @returns true when the chunk holds only recall tool calls/results.
 */
export function isRecallOnlyChunk(
  eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  shadowedSeqs: readonly SessionSeq[],
  excludeSeq: SessionSeq | null,
): boolean {
  const recallCallIds = new Set<string>()
  let recallResultCount = 0
  let nonEmptyCount = 0
  for (const seq of shadowedSeqs) {
    if (seq === excludeSeq) continue
    const event = eventsBySeq.get(seq)
    if (event === undefined) continue
    switch (event.type) {
      case 'assistant/message': {
        nonEmptyCount += 1
        let sawRecallCall = false
        for (const block of event.data.message.content) {
          if (block.type === 'reasoning') continue
          if (block.type === 'text') {
            if (block.text.trim().length > 0) return false
            continue
          }
          if (block.type === 'tool-call' && RECALL_TOOL_NAMES.has(block.name)) {
            recallCallIds.add(block.id)
            sawRecallCall = true
            continue
          }
          return false
        }
        if (!sawRecallCall) return false
        break
      }
      case 'tool/result': {
        nonEmptyCount += 1
        if (!recallCallIds.has(event.data.message.toolCallId)) return false
        recallResultCount += 1
        break
      }
      default:
        return false
    }
  }
  return nonEmptyCount > 0 && recallResultCount > 0
}

function makeSlice(
  nodes: readonly TokenSurfaceNode[],
  surfaceNodes: readonly SessionSeq[],
  startIdx: number,
  endIdx: number,
  eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  surfaceStateSeq: SessionSeq | null,
): PlannedSlice {
  const sliceNodes = nodes.slice(startIdx, endIdx + 1)
  const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1)
  const start = surfaceNodes[startIdx]
  const end = surfaceNodes[endIdx]
  /* v8 ignore next -- caller supplies validated inclusive surface bounds. */
  if (start === undefined || end === undefined) {
    throw new Error('compact-recallable: planned slice bounds out of range')
  }
  const hasNonStateEvent = shadowedSeqs.some(seq => seq !== surfaceStateSeq)
  const codeOnlyState = !hasNonStateEvent
  const codeOnlyRecall = !codeOnlyState && isRecallOnlyChunk(eventsBySeq, shadowedSeqs, surfaceStateSeq)
  const codeOnly = codeOnlyState || codeOnlyRecall
  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs,
    shadowedTokenCount: sliceNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
    shadowedRouteTokenCount: sliceNodes.reduce((sum, node) => sum + node.tokens, 0),
    codeOnly,
    ...codeOnlyState
      ? { codeOnlyReason: 'state-only' as const }
      : codeOnlyRecall
        ? { codeOnlyReason: 'recall-only' as const }
        : {},
  }
}

/** Find a balanced cut near `targetIdx` within `[cursor, maxEnd]`, preferring turn boundaries. */
function chooseBalancedCut(
  session: Session,
  surfaceNodes: readonly SessionSeq[],
  nodes: readonly TokenSurfaceNode[],
  cursor: number,
  maxEnd: number,
  chunkTokens: number,
  turnStarts: ReadonlySet<number>,
): number | null {
  let acc = 0
  let rawEnd = cursor
  for (let i = cursor; i <= maxEnd; i += 1) {
    const node = nodes[i]
    /* v8 ignore next -- i stays within nodes bounds. */
    if (node === undefined) break
    if (acc + node.tokens > chunkTokens && i > cursor) break
    acc += node.tokens
    rawEnd = i
    if (acc >= chunkTokens) break
  }

  const minTurnTokens = Math.floor(chunkTokens * 0.5)
  const maxTurnTokens = Math.floor(chunkTokens * 1.25)
  let running = 0
  let bestTurnCut: number | null = null
  let bestTurnDistance = Number.POSITIVE_INFINITY
  for (let i = cursor; i <= maxEnd; i += 1) {
    const node = nodes[i]
    /* v8 ignore next -- i stays within nodes bounds. */
    if (node === undefined) break
    running += node.tokens
    const nextSeq = surfaceNodes[i + 1]
    const cutSeq = surfaceNodes[i]
    if (running >= minTurnTokens && running <= maxTurnTokens && nextSeq !== undefined && cutSeq !== undefined
      && turnStarts.has(nextSeq) && toolPairingBalancedAfter(session, cutSeq)) {
      const distance = Math.abs(running - chunkTokens)
      if (distance < bestTurnDistance) {
        bestTurnDistance = distance
        bestTurnCut = i
      }
    }
    if (running > maxTurnTokens) break
  }
  if (bestTurnCut !== null) return bestTurnCut

  // Snap backward from rawEnd first to respect the chunk target.
  for (let i = rawEnd; i >= cursor; i -= 1) {
    const seq = surfaceNodes.at(i)
    /* v8 ignore next -- i is bounded within [cursor, rawEnd] ⊆ surfaceNodes. */
    if (seq === undefined) break
    if (toolPairingBalancedAfter(session, seq)) return i
  }
  // Otherwise snap forward while preserving at least one node for the trailing state slice.
  for (let i = rawEnd + 1; i <= maxEnd; i += 1) {
    const seq = surfaceNodes.at(i)
    /* v8 ignore next -- i is bounded within [rawEnd + 1, maxEnd] ⊆ surfaceNodes. */
    if (seq === undefined) break
    if (toolPairingBalancedAfter(session, seq)) return i
  }
  return null
}

/**
 * Partition the selected stale span into zero or more balanced stub chunks
 * targeting `chunkTokens`, plus one non-empty trailing state slice.
 * @param session - session supplying balanced-boundary checks.
 * @param range - validated compactable span.
 * @param measurement - token-meter snapshot matching the session surface.
 * @param state - projected recallable state carrying `turnStartSeqs`.
 * @param eventsBySeq - log events indexed by seq for recall-only detection.
 * @param chunkTokens - target chunk budget in tokens.
 * @returns stub chunks followed by the trailing mutable state slice.
 */
export function planChunks(
  session: Session,
  range: RecallableRangeSelection,
  measurement: TokenMeasurement,
  state: RecallableCompactionState,
  eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  chunkTokens: number,
): ChunkPlan {
  const nodes = measurement.nodes
  const surfaceNodes = session.surface.nodes
  let totalTokens = 0
  for (const node of nodes.slice(range.startIdx, range.endIdx + 1)) {
    totalTokens += node.tokens
  }
  if (totalTokens <= chunkTokens || range.startIdx === range.endIdx) {
    return {
      stubChunks: [],
      stateSlice: makeSlice(nodes, surfaceNodes, range.startIdx, range.endIdx, eventsBySeq, range.surfaceStateSeq),
    }
  }

  const turnStarts = new Set<number>(state.turnStartSeqs)
  const stubChunks: PlannedSlice[] = []
  let cursor = range.startIdx
  let remainingTokens = totalTokens

  while (cursor < range.endIdx && remainingTokens > chunkTokens) {
    const cut = chooseBalancedCut(session, surfaceNodes, nodes, cursor, range.endIdx - 1, chunkTokens, turnStarts)
    if (cut === null) break
    stubChunks.push(makeSlice(nodes, surfaceNodes, cursor, cut, eventsBySeq, range.surfaceStateSeq))
    let chunkTokenSum = 0
    for (const node of nodes.slice(cursor, cut + 1)) chunkTokenSum += node.tokens
    remainingTokens -= chunkTokenSum
    cursor = cut + 1
  }

  const stateSlice = makeSlice(nodes, surfaceNodes, cursor, range.endIdx, eventsBySeq, range.surfaceStateSeq)
  return { stubChunks, stateSlice }
}
