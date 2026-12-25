/**
 * Dual-track background auto-extractor driven by compaction summaries and idle
 * turn intervals, using fail-closed JSON parsing and clean disposal cancellation.
 *
 * @module @deepseek-ai/dsh-tool-memory/extractor
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { MemoryExtractedCandidate, MemoryKind, MemoryScope } from '@deepseek-ai/dsh-memory'
import type { MemoryBaselineProjectionState } from './projection.ts'

/** Validated configuration for automatic memory extraction. */
export interface AutoExtractOptions {
  readonly enabled: boolean
  readonly everyTurns: number
  readonly minTranscriptChars: number
  readonly provider: string
  readonly model: string
  readonly maxTokens: number
}

interface SessionTracker {
  lastExtractedSeq: number
  lastExtractedTurn: number
}

const VALID_SCOPES: readonly MemoryScope[] = ['user', 'project']
const VALID_KINDS: readonly MemoryKind[] = ['user', 'feedback', 'project', 'reference']

const EXTRACT_SYSTEM_PROMPT = [
  'You extract durable cross-session memories from a coding conversation transcript.',
  'Return ONLY a JSON array (possibly empty `[]`). Each object must contain:',
  '  scope ("user" | "project"), kind ("user" | "feedback" | "project" | "reference"),',
  '  title (concise string), summary (one-line string), content (durable markdown >= 16 chars),',
  '  confidence ("high" | "low"), optional verifiedPaths (string[]).',
  'Include only explicit user corrections/feedback, stable preferences, project conventions, or durable references.',
  'Ignore transient errors, ports, localhost URLs, session ids, commit logs, and temporary progress notes.',
].join('\n')

/** Extract plain text from an array of content blocks. */
function plainText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter(block => block.type === 'text')
    .map(block => block.text.trim())
    .filter(Boolean)
    .join('\n')
}

/** Format selected session events into a compact extraction transcript, excluding baseline reminders. */
function formatTranscript(events: readonly SessionEvent[]): string {
  const lines: string[] = []
  for (const event of events) {
    if (event.type === 'user/message') {
      if (event.data.source.kind === 'memory-baseline') continue
      const text = plainText(event.data.content)
      if (text.length > 0) lines.push(`USER: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = plainText(event.data.message.content)
      if (text.length > 0) lines.push(`ASSISTANT: ${text}`)
    } else if (event.type === 'tool/result') {
      const text = plainText(event.data.message.content)
      if (text.length > 0) lines.push(`TOOL: ${text}`)
    }
  }
  return lines.join('\n')
}

/**
 * Fail-closed parser converting model text into validated extracted candidates.
 * @param rawText - raw assistant text returned by the extractor model.
 * @returns validated candidates, or `undefined` when the payload is malformed.
 */
export function parseExtractedCandidates(rawText: string): MemoryExtractedCandidate[] | undefined {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch (parseError) {
    // Malformed model JSON falls back to undefined so callers fail closed without admitting partial memories.
    void parseError
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const candidates: MemoryExtractedCandidate[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) return undefined
    const rec = item as Record<string, unknown>
    const scope = rec['scope']
    const kind = rec['kind']
    const title = rec['title']
    const summary = rec['summary']
    const content = rec['content']
    const confidence = rec['confidence']
    const verifiedPaths = rec['verifiedPaths']
    if (typeof scope !== 'string' || !(VALID_SCOPES as readonly string[]).includes(scope)) return undefined
    if (typeof kind !== 'string' || !(VALID_KINDS as readonly string[]).includes(kind)) return undefined
    if (typeof title !== 'string' || typeof summary !== 'string' || typeof content !== 'string') return undefined
    if (confidence !== 'high' && confidence !== 'low') return undefined
    if (verifiedPaths !== undefined
      && (!Array.isArray(verifiedPaths) || !verifiedPaths.every(entry => typeof entry === 'string'))) {
      return undefined
    }
    candidates.push({
      scope: scope as MemoryScope,
      kind: kind as MemoryKind,
      title,
      summary,
      content,
      confidence,
      ...(verifiedPaths === undefined ? {} : { verifiedPaths: verifiedPaths as string[] }),
    })
  }
  return candidates
}

/** Background controller owning event triggers, concurrency locks, and teardown cancellation. */
export class MemoryAutoExtractor {
  private readonly trackers = new WeakMap<Session, SessionTracker>()
  private readonly inFlight = new WeakSet<Session>()
  private readonly controllers = new Set<AbortController>()
  private readonly tasks = new Set<Promise<void>>()
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly config: AutoExtractOptions,
    private readonly projection: ProjectionHandle<MemoryBaselineProjectionState>,
  ) {}

  /** Register lifecycle listeners and dispose active extraction jobs on teardown. */
  mount(): void {
    if (!this.config.enabled) return
    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'compaction/summary') {
        this.schedule(session, { kind: 'compaction', shadowedSeqs: event.data.shadowedSeqs })
      }
    })
    this.ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        this.schedule(agent.session, { kind: 'idle' })
      }
    })
    this.ctx.effect(() => async () => {
      this.disposed = true
      for (const controller of this.controllers) {
        controller.abort()
      }
      await Promise.allSettled(this.tasks)
    }, 'tool-memory.extractor')
  }

  private trackerFor(session: Session, state: MemoryBaselineProjectionState): SessionTracker {
    let tracker = this.trackers.get(session)
    if (tracker === undefined) {
      tracker = { lastExtractedSeq: state.lastExtractedSeq, lastExtractedTurn: 0 }
      this.trackers.set(session, tracker)
    }
    return tracker
  }

  private schedule(
    session: Session,
    trigger: { kind: 'idle' } | { kind: 'compaction'; shadowedSeqs: readonly SessionSeq[] },
  ): void {
    if (this.disposed || this.inFlight.has(session)) return
    const llm = this.ctx.get('llm')
    const sessionQuery = this.ctx.get('sessionQuery')
    if (llm === undefined || sessionQuery === undefined) return
    const state = this.projection.stateOf(session)
    const tracker = this.trackerFor(session, state)
    if (trigger.kind === 'idle' && (state.turnsCompleted - tracker.lastExtractedTurn) < this.config.everyTurns) {
      return
    }
    const provider = this.config.provider.trim().length > 0
      ? this.config.provider.trim()
      : (state.answeredRoute?.provider ?? '')
    const model = this.config.model.trim().length > 0
      ? this.config.model.trim()
      : (state.answeredRoute?.model ?? '')
    if (provider.length === 0 || model.length === 0) return

    const controller = new AbortController()
    this.controllers.add(controller)
    this.inFlight.add(session)
    const task = this.runExtraction(llm, sessionQuery, session, trigger, state, tracker, provider, model, controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          this.ctx.logger.warn(`tool-memory: auto-extraction failed: ${String(error)}`)
        }
      })
      .finally(() => {
        this.inFlight.delete(session)
        this.controllers.delete(controller)
        this.tasks.delete(task)
      })
    this.tasks.add(task)
  }

  private async runExtraction(
    llm: Context['llm'],
    sessionQuery: Context['sessionQuery'],
    session: Session,
    trigger: { kind: 'idle' } | { kind: 'compaction'; shadowedSeqs: readonly SessionSeq[] },
    state: MemoryBaselineProjectionState,
    tracker: SessionTracker,
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()

    const snapshot = await sessionQuery.readSession(session.id)
    signal.throwIfAborted()
    const shadowed = trigger.kind === 'compaction' ? new Set(trigger.shadowedSeqs) : undefined
    const selected = shadowed === undefined
      ? snapshot.events.filter(event => event.seq > tracker.lastExtractedSeq)
      : snapshot.events.filter(event => shadowed.has(event.seq))
    const maxSeq = selected.at(-1)?.seq ?? tracker.lastExtractedSeq
    const transcript = formatTranscript(selected)
    if (transcript.length < this.config.minTranscriptChars) {
      tracker.lastExtractedSeq = Math.max(tracker.lastExtractedSeq, maxSeq)
      tracker.lastExtractedTurn = Math.max(tracker.lastExtractedTurn, state.turnsCompleted)
      return
    }

    let deltaText = ''
    let blockText = ''
    let truncated = false
    for await (const chunk of llm.stream({
      provider,
      model,
      maxTokens: this.config.maxTokens,
      signal,
      system: EXTRACT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
    })) {
      if (chunk.type === 'text-delta') {
        deltaText += chunk.text
      } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
        blockText += chunk.block.text
      } else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        if (!signal.aborted) {
          this.ctx.logger.warn(`tool-memory: extraction stream finished with ${chunk.reason.kind}: ${chunk.reason.failure.message}`)
        }
        return
      } else if (chunk.type === 'finish' && (chunk.reason.kind as string) === 'max-tokens') {
        truncated = true
      } else if (chunk.type === 'finish' && (chunk.reason.kind as string) === 'length') {
        truncated = true
      }
    }
    signal.throwIfAborted()
    const outputText = deltaText.length > 0 ? deltaText : blockText
    const candidates = parseExtractedCandidates(outputText)
    if (candidates === undefined) {
      this.ctx.logger.warn('tool-memory: ignoring malformed auto-extraction JSON output')
      if (!truncated) {
        tracker.lastExtractedSeq = Math.max(tracker.lastExtractedSeq, maxSeq)
        tracker.lastExtractedTurn = Math.max(tracker.lastExtractedTurn, state.turnsCompleted)
      }
      return
    }
    if (candidates.length > 0) {
      const cwd = this.ctx.workingDirectory.get(session)
      await this.ctx.memory.admitExtracted(cwd, candidates, session.id, signal)
    }
    tracker.lastExtractedSeq = Math.max(tracker.lastExtractedSeq, maxSeq)
    tracker.lastExtractedTurn = Math.max(tracker.lastExtractedTurn, state.turnsCompleted)
  }
}
