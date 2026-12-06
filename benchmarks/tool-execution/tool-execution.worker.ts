/** Production tool, shell, and subprocess entry points under compiled plain Node. @module */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import PwshLocalExecutor, { resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { FILE_TEXT, NOOP_CALLS, READ_CALLS, RETAINED_BYTES, SCENARIOS, STDOUT_BYTES } from './workload.ts'
import type { ToolExecutionScenario } from './workload.ts'
import type { ToolBenchmarkEnvironment, ToolBenchmarkMeasurement, ToolBenchmarkReport } from './types.ts'

/** An operation's timer endpoints; validation runs after finish. */
function measurement(): { finish(): { wallMs: number; cpuMs: number } } {
  const cpuStart = process.cpuUsage()
  const start = performance.now()
  return { finish() {
    const wallMs = performance.now() - start
    const cpu = process.cpuUsage(cpuStart)
    return { wallMs, cpuMs: (cpu.user + cpu.system) / 1000 }
  } }
}

function call(name: string, index: number, args: Record<string, string>): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(`benchmark-${index}`), name, arguments: JSON.stringify(args) }
}

async function toolsContext(ctx: Context, root: string, enabled: boolean, metrics: ToolExecutionMetrics[]): Promise<void> {
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService, { executionMetrics: enabled })
  await ctx.plugin(NativeToolRegistry)
  // The same observer remains attached in both modes, so the flag alone selects instrumentation.
  ctx.on('tools/metrics', (metric) => { metrics.push(metric); return undefined })
  await ctx.plugin(LocalFileSystem, { cwd: root })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
}

async function measure(scenario: ToolExecutionScenario, root: string): Promise<ToolBenchmarkReport> {
  const environment: ToolBenchmarkEnvironment = {
    platform: process.platform, architecture: process.arch, node: process.versions.node,
    v8: process.versions.v8, cpuModel: cpus()[0]?.model ?? 'unknown', parallelism: availableParallelism(),
  }
  const ctx = new Context()
  const metrics: ToolExecutionMetrics[] = []
  const signal = AbortSignal.timeout(30_000)
  let timed: { wallMs: number; cpuMs: number }
  let calls = 1
  let output: ToolBenchmarkMeasurement['output']
  let executable: string | undefined
  let heapBefore = 0
  try {
    if (scenario === 'pwsh-cold' || scenario === 'stdout-spill') {
      const spillRoot = join(root, 'spill')
      await mkdir(spillRoot, { mode: 0o700 })
      await ctx.plugin(LocalSubprocessRuntime)
      // Only the storage location changes: parent-owned temporary roots survive a worker failure.
      const subprocess = ctx.subprocess as LocalSubprocessRuntime
      subprocess.internals.spillDir = spillRoot
      if (scenario === 'pwsh-cold') {
        try {
          executable = await ctx.subprocess.resolveExecutable(resolvePwshPath(), undefined, signal)
        } catch (error: unknown) {
          if (!(error instanceof SubprocessExecutableNotFoundError)) throw error
          return { status: 'skipped', scenario, environment, reason: 'PowerShell executable is not installed on this host' }
        }
        await ctx.plugin(PwshLocalExecutor, { cwd: root, pwshPath: executable })
        global.gc?.()
        heapBefore = process.memoryUsage().heapUsed
        const timer = measurement()
        const running = await ctx.shell.execute(ctx.shell.resolve({ command: '', workdir: root, signal, sandboxPolicy: undefined }))
        const result = await running.result()
        timed = timer.finish()
        if (result.exitCode !== 0 || result.signal !== null || result.timedOut || result.aborted) {
          throw new Error(`PowerShell sample failed: ${JSON.stringify(result)}`)
        }
      } else {
        global.gc?.()
        heapBefore = process.memoryUsage().heapUsed
        const timer = measurement()
        const running = ctx.subprocess.spawn({
          argv: [process.execPath, join(import.meta.dirname, 'stdout-fixture.js')], cwd: root, signal,
          stdio: { stdin: 'ignore', stdout: { maxBytes: RETAINED_BYTES, spill: { maxBytes: 2 * STDOUT_BYTES } }, stderr: { maxBytes: RETAINED_BYTES } },
          graceMs: 1000,
        })
        const result = await running.done
        const collected = running.collected.stdout?.readFrom(0)
        timed = timer.finish()
        if (result.exitCode !== 0 || result.signal !== null || signal.aborted || collected?.spillPath === undefined || !collected.lossy) {
          throw new Error(`stdout sample failed: ${JSON.stringify({ result, collected, aborted: signal.aborted })}`)
        }
        const spilledBytes = (await stat(collected.spillPath)).size
        const retainedBytes = Buffer.byteLength(collected.text)
        if (spilledBytes !== STDOUT_BYTES || collected.nextOffset !== STDOUT_BYTES || retainedBytes !== RETAINED_BYTES) {
          throw new Error('stdout sample did not retain the expected tail and complete spill file')
        }
        output = { emittedBytes: collected.nextOffset, retainedBytes, spilledBytes }
      }
    } else {
      await toolsContext(ctx, root, scenario !== 'noop-off', metrics)
      const noOp = scenario === 'noop-off' || scenario === 'noop-on'
      if (noOp) {
        ctx.tools.register(defineTool({
          name: 'benchmark_noop', description: 'Return a fixed synthetic benchmark value.', parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          isConcurrencySafe: () => true,
          async execute() { return 'ok' },
        }))
      } else {
        await ctx.plugin(ToolFs, { readImage: false, edit: false, applyPatch: false })
        await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(root, `read-${index}.txt`), FILE_TEXT)))
      }
      global.gc?.()
      heapBefore = process.memoryUsage().heapUsed
      const timer = measurement()
      if (noOp || scenario === 'read-ten') {
        calls = noOp ? NOOP_CALLS : READ_CALLS
        for (let index = 0; index < calls; index += 1) {
          const batch = await ctx.tools.execute({
            calls: [noOp ? call('benchmark_noop', index, {}) : call('read', index, { file_path: 'read-0.txt' })], signal,
          })
          if (batch.results[0]?.result.isError !== false) throw new Error('tool sample did not return one successful result')
        }
      } else {
        const batchCalls = [
          ...Array.from({ length: 5 }, (_, index) => call('read', index, { file_path: `read-${index}.txt` })),
          ...Array.from({ length: 2 }, (_, index) => call('write', index + 5, { file_path: `write-${index}.txt`, content: FILE_TEXT })),
        ]
        calls = batchCalls.length
        const batch = await ctx.tools.execute({ calls: batchCalls, signal, maxParallelToolCalls: 5 })
        if (batch.results.length !== calls || batch.results.some(({ result }) => result.isError)) {
          throw new Error('mixed tool sample did not return seven successful results')
        }
      }
      timed = timer.finish()
      if (scenario === 'mixed-seven') {
        for (let index = 0; index < 2; index += 1) {
          if (await readFile(join(root, `write-${index}.txt`), 'utf8') !== FILE_TEXT) throw new Error('write sample did not publish the expected file')
        }
      }
      if (metrics.length !== (scenario === 'noop-off' ? 0 : calls)) throw new Error('metrics sample count differs from completed calls')
    }
    global.gc?.()
    return {
      status: 'measured', scenario, environment, ...timed,
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
      retainedHeapBytes: process.memoryUsage().heapUsed - heapBefore,
      calls, metrics, ...output === undefined ? {} : { output }, ...executable === undefined ? {} : { executable },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-tools': import.meta.resolve('@deepseek-ai/dsh-tools'),
  '@deepseek-ai/dsh-tool-fs': import.meta.resolve('@deepseek-ai/dsh-tool-fs'),
  '@deepseek-ai/dsh-fs-local': import.meta.resolve('@deepseek-ai/dsh-fs-local'),
  '@deepseek-ai/dsh-pwsh-local': import.meta.resolve('@deepseek-ai/dsh-pwsh-local'),
  '@deepseek-ai/dsh-subprocess-local': import.meta.resolve('@deepseek-ai/dsh-subprocess-local'),
})
const scenario = process.argv[2]
const root = process.argv[3]
if (scenario === undefined || !SCENARIOS.some(candidate => candidate === scenario) || root === undefined || !isAbsolute(root)) {
  throw new Error('usage: tool-execution.worker.js <scenario> <absolute-private-root>')
}
console.log(JSON.stringify(await measure(scenario as ToolExecutionScenario, root)))
