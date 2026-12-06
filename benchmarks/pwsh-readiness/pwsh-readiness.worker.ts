/** Cold and warm real PowerShell calls through the production native registry and PTY backend. @module */

import { mkdir, realpath } from 'node:fs/promises'
import { availableParallelism, cpus, release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SESSION_FORMAT_VERSION, Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TerminalSessionService from '@deepseek-ai/dsh-terminal'
import * as TerminalBash from '@deepseek-ai/dsh-terminal-bash'
import * as ToolPwshPersistent from '@deepseek-ai/dsh-tool-pwsh-persistent'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { type ToolExecutionMetrics, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import z from 'zod'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { interval, ReadinessObserver, timePoint } from './observer.ts'
import type { ReadinessCall, ReadinessEnvironment, ReadinessReport, ShellFacts } from './types.ts'
import { COLD_COMMAND, MODES, RUN_TIMEOUT_MS, TERMINAL_CONFIG, WARM_CALLS, WARM_COMMAND } from './workload.ts'
import type { ReadinessMode } from './workload.ts'

const shellFactsSchema = z.object({
  version: z.string().min(1), psReadLine: z.string(), pid: z.number().int().positive(),
  cwd: z.string().min(1), keep: z.string(), count: z.number().int().nonnegative(),
})

const FACTS_COMMAND = [
  '$benchReadLine = Get-Module PSReadLine',
  "$benchReadLineVersion = if ($null -eq $benchReadLine) { '' } else { $benchReadLine.Version.ToString() }",
  '[ordered]@{ version=$PSVersionTable.PSVersion.ToString(); psReadLine=$benchReadLineVersion; pid=$PID; cwd=(Get-Location).Path; keep=$env:DSH_BENCH_KEEP; count=$global:DSH_BENCH_COUNT } | ConvertTo-Json -Compress',
].join('; ')

async function owner(ctx: Context, root: string): Promise<Agent> {
  const id = brandString<SessionId>('pwsh-readiness-benchmark')
  const scope = ctx.plugin(() => {})
  const session = Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd: root, isSeeded: false })
  const agent: Agent = {
    id, options: {}, session, model: unsupportedModel(), inbox: unsupportedInbox(), status: 'idle', ctx: scope.ctx,
    send() {}, followup() {}, inject() {}, cancel() {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    runMaintenance: task => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(agent)
  return agent
}

function resultText(result: ToolExecutionResult): string {
  if (result.isError) throw new Error(`PowerShell benchmark tool failed: ${JSON.stringify(result.content)}`)
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

async function measure(mode: ReadinessMode, rawRoot: string): Promise<ReadinessReport> {
  const root = await realpath(rawRoot)
  const nested = join(root, 'nested')
  await mkdir(nested)
  const environment: ReadinessEnvironment = {
    platform: process.platform, architecture: process.arch, release: release(), node: process.versions.node,
    v8: process.versions.v8, cpuModel: cpus()[0]?.model ?? 'unknown', parallelism: availableParallelism(),
    terminal: TERMINAL_CONFIG,
    transport: process.platform === 'win32' ? 'conpty-bundled-openconsole' : 'posix-pty',
  }
  const ctx = new Context()
  const metrics = new Map<string, ToolExecutionMetrics>()
  const signal = AbortSignal.timeout(RUN_TIMEOUT_MS)
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    let executable: string
    try {
      executable = await ctx.subprocess.resolveExecutable(resolvePwshPath(process.env.DSH_BENCH_PWSH_PATH), undefined, signal)
    } catch (error: unknown) {
      if (!(error instanceof SubprocessExecutableNotFoundError)) throw error
      return { status: 'skipped', mode, environment, reason: 'PowerShell executable is not installed or the selected path does not exist' }
    }
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService, { executionMetrics: true })
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: root })
    await ctx.plugin(TerminalBash, { ...TERMINAL_CONFIG, shellPath: executable })
    await ctx.plugin(ToolPwshPersistent, { eventDrivenReadiness: mode === 'on', timeoutMs: 300_000 })
    ctx.on('tools/metrics', (metric) => { metrics.set(metric.callId, metric); return undefined })
    const observer = new ReadinessObserver(ctx)
    const agent = await owner(ctx, root)

    const execute = async (callId: string, command: string): Promise<ToolExecutionResult> => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>(callId), name: 'pwsh', arguments: JSON.stringify({ command }) }],
        agent, signal,
      })
      const completed = batch.results[0]
      if (batch.results.length !== 1 || completed === undefined) throw new Error('PowerShell benchmark omitted its single tool result')
      return completed.result
    }
    if (global.gc === undefined) throw new Error('PowerShell readiness benchmark requires --expose-gc')
    global.gc()
    const heapBefore = process.memoryUsage().heapUsed
    const coldId = `readiness-${mode}-cold`
    observer.begin(coldId)
    const coldResult = await execute(coldId, COLD_COMMAND)
    const cold = observer.finish(metrics)
    if (resultText(coldResult) !== 'ready') throw new Error('PowerShell cold command did not produce its expected output')

    const stateCommand = [
      `Set-Location '${nested.replaceAll("'", "''")}'`,
      "$env:DSH_BENCH_KEEP = 'persisted'",
      '$global:DSH_BENCH_COUNT = 0',
      FACTS_COMMAND,
    ].join('; ')
    const initial: ShellFacts = shellFactsSchema.parse(JSON.parse(resultText(await execute(`readiness-${mode}-state`, stateCommand))))
    const sessions = ctx.terminals.list(agent)
    const session = sessions[0]
    if (sessions.length !== 1 || session?.status.kind !== 'running' || initial.cwd !== nested || initial.keep !== 'persisted') {
      throw new Error('PowerShell warm series did not start in one initialized session')
    }

    const warm: ReadinessCall[] = []
    const results: ToolExecutionResult[] = []
    const warmStart = timePoint()
    for (let index = 0; index < WARM_CALLS; index++) {
      const callId = `readiness-${mode}-warm-${index}`
      observer.begin(callId)
      results.push(await execute(callId, WARM_COMMAND))
      warm.push(observer.finish(metrics))
    }
    const warmTotal = interval(warmStart, timePoint())
    if (results.some(result => resultText(result) !== 'ready')) throw new Error('PowerShell warm command produced unexpected output')

    const final: ShellFacts = shellFactsSchema.parse(JSON.parse(resultText(await execute(`readiness-${mode}-verify`, FACTS_COMMAND))))
    const remaining = ctx.terminals.list(agent)
    if (remaining.length !== 1 || remaining[0]?.sessionId !== session.sessionId || remaining[0]?.pid !== session.pid
      || final.pid !== initial.pid || final.cwd !== initial.cwd || final.keep !== initial.keep || final.count !== WARM_CALLS) {
      throw new Error('PowerShell warm series changed its process, directory, environment, or execution count')
    }
    global.gc()
    return {
      status: 'measured', mode, environment, executable, shell: final, terminalPid: session.pid ?? null,
      cold, warm, warmTotal, peakRssMiB: process.resourceUsage().maxRSS / 1024,
      retainedHeapBytes: process.memoryUsage().heapUsed - heapBefore,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-tools': import.meta.resolve('@deepseek-ai/dsh-tools'),
  '@deepseek-ai/dsh-tool-registry-native': import.meta.resolve('@deepseek-ai/dsh-tool-registry-native'),
  '@deepseek-ai/dsh-tool-pwsh-persistent': import.meta.resolve('@deepseek-ai/dsh-tool-pwsh-persistent'),
  '@deepseek-ai/dsh-terminal': import.meta.resolve('@deepseek-ai/dsh-terminal'),
  '@deepseek-ai/dsh-terminal-bash': import.meta.resolve('@deepseek-ai/dsh-terminal-bash'),
  '@deepseek-ai/dsh-subprocess-local': import.meta.resolve('@deepseek-ai/dsh-subprocess-local'),
  '@deepseek-ai/dsh-working-directory': import.meta.resolve('@deepseek-ai/dsh-working-directory'),
})
const mode = process.argv[2]
const root = process.argv[3]
if ((mode !== MODES[0] && mode !== MODES[1]) || root === undefined || !isAbsolute(root)) {
  throw new Error('usage: pwsh-readiness.worker.js <off|on> <absolute-private-root>')
}
console.log(JSON.stringify(await measure(mode, root)))
