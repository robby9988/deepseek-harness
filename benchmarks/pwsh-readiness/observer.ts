/** Passive, bounded observations around real terminal output and tool settlement. @module */

import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import type { TerminalWaitReason } from '@deepseek-ai/dsh-terminal'
import type { ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import { CONTROLLED_PROMPT, TerminalSanitizer } from './diagnostic-adapter.ts'
import type { MeasuredInterval, ReadinessCall } from './types.ts'

const OBSERVED_TEXT_LIMIT = 4_096
const END_PREFIX = /__DSH_PERSISTENT_PWSH_END_[a-f0-9-]+:/u

/** Parent-process timestamp with its corresponding cumulative CPU counters. */
export interface TimePoint {
  readonly wall: number
  readonly cpu: NodeJS.CpuUsage
}

/** Take one local wall/CPU sample; never subtract clocks from different processes. @returns Current counters. */
export function timePoint(): TimePoint {
  const cpu = process.cpuUsage()
  return { wall: performance.now(), cpu }
}

/**
 * Measure the interval between two observations in the same worker.
 * @param start - earlier observation.
 * @param end - later observation.
 * @returns wall milliseconds and worker CPU milliseconds.
 */
export function interval(start: TimePoint, end: TimePoint): MeasuredInterval {
  return {
    wallMs: end.wall - start.wall,
    cpuMs: (end.cpu.user - start.cpu.user + end.cpu.system - start.cpu.system) / 1000,
  }
}

interface ActiveObservation {
  callId: string
  start: TimePoint
  endPrefix: string | undefined
  text: string
  promptTail: string | undefined
  end: TimePoint | undefined
  prompt: TimePoint | undefined
  terminal: TimePoint | undefined
  sends: number
  foregroundInspections: number
  waitReasons: TerminalWaitReason[]
}

function observedInterval(start: TimePoint | undefined, end: TimePoint | undefined): MeasuredInterval | null {
  return start === undefined || end === undefined || start.wall > end.wall ? null : interval(start, end)
}

/** Observers remain identical in both configurations and never synthesize terminal readiness. */
export class ReadinessObserver {
  private active: ActiveObservation | undefined

  /** @param ctx - worker-owned production composition; its effects remove every observer. */
  constructor(ctx: Context) {
    ctx.effect(() => {
      const cleanups: Array<() => void> = []
      const spawnTerminal = ctx.subprocess.spawnTerminal.bind(ctx.subprocess)
      const startSend = ctx.terminals.startSend.bind(ctx.terminals)
      ctx.subprocess.spawnTerminal = async (spec) => {
        const terminal = await spawnTerminal(spec)
        cleanups.push(this.observeTerminal(terminal))
        return terminal
      }
      ctx.terminals.startSend = (owner, id, request) => {
        const active = this.active
        if (active !== undefined) {
          active.sends += 1
          const endPrefix = END_PREFIX.exec(request.text)?.[0]
          if (endPrefix !== undefined) active.endPrefix = endPrefix
        }
        const operation = startSend(owner, id, request)
        void operation.done.then((result) => {
          if (active === undefined) return
          active.terminal = timePoint()
          active.waitReasons.push(result.waitReason)
        }, () => {})
        return operation
      }
      return () => {
        ctx.terminals.startSend = startSend
        ctx.subprocess.spawnTerminal = spawnTerminal
        for (const cleanup of cleanups) cleanup()
      }
    })
  }

  /** @param callId - unique invocation identity, also used to join the production metrics event. */
  begin(callId: string): void {
    if (this.active !== undefined) throw new Error('readiness benchmark cannot observe overlapping tool calls')
    this.active = {
      callId, start: timePoint(), endPrefix: undefined, text: '', promptTail: undefined,
      end: undefined, prompt: undefined, terminal: undefined, sends: 0, foregroundInspections: 0, waitReasons: [],
    }
  }

  /**
   * End the current call before inspecting its returned output.
   * @param metrics - production metrics indexed by invocation id.
   * @returns completed intervals and observed readiness reasons.
   */
  finish(metrics: ReadonlyMap<string, ToolExecutionMetrics>): ReadinessCall {
    const end = timePoint()
    const active = this.active
    this.active = undefined
    if (active === undefined) throw new Error('readiness benchmark has no active tool call')
    const metric = metrics.get(active.callId)
    if (metric === undefined) throw new Error(`readiness benchmark missed metrics for ${active.callId}`)
    return {
      callId: active.callId,
      ...interval(active.start, end),
      endToTerminal: observedInterval(active.end, active.terminal),
      promptToTerminal: observedInterval(active.prompt, active.terminal),
      terminalToTool: observedInterval(active.terminal, end),
      sends: active.sends, foregroundInspections: active.foregroundInspections,
      waitReasons: active.waitReasons, metrics: metric,
    }
  }

  private observeTerminal(terminal: SubprocessTerminalHandle): () => void {
    const decoder = new StringDecoder('utf8')
    const sanitizer = new TerminalSanitizer(OBSERVED_TEXT_LIMIT)
    const inspectForeground = terminal.inspectForeground.bind(terminal)
    terminal.inspectForeground = async () => {
      if (this.active !== undefined) this.active.foregroundInspections += 1
      return await inspectForeground()
    }
    const onData = (chunk: Buffer): void => {
      const decoded = decoder.write(chunk)
      const sanitized = sanitizer.push(decoded)
      const active = this.active
      if (active?.endPrefix === undefined) return
      const at = timePoint()
      active.text = (active.text + sanitized.text).slice(-OBSERVED_TEXT_LIMIT)
      if (active.end === undefined) {
        const marker = active.text.lastIndexOf(active.endPrefix)
        if (marker >= 0 && /^\d+ *\r?\n/u.test(active.text.slice(marker + active.endPrefix.length))) active.end = at
      }
      if (active.end === undefined) return
      if (sanitized.prompt) {
        active.promptTail = ''
        active.prompt = undefined
      }
      if (active.promptTail !== undefined && sanitized.promptTail !== undefined) {
        active.promptTail = (active.promptTail + sanitized.promptTail).slice(0, CONTROLLED_PROMPT.length + 1)
        active.prompt = active.promptTail === CONTROLLED_PROMPT ? active.prompt ?? at : undefined
      }
    }
    terminal.output.on('data', onData)
    return () => {
      terminal.output.off('data', onData)
      terminal.inspectForeground = inspectForeground
    }
  }
}
