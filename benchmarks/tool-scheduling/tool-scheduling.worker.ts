/** Plain-Node measurement of production scheduling with synthetic file capabilities. @module */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolBatchResult } from '@deepseek-ai/dsh-tools'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { DUPLICATE_CALLS, FILE_TEXT, GLOB_FILES, MODES, NOOP_CALLS, SCENARIOS } from './workload.ts'
import type { SchedulingMode, SchedulingScenario } from './workload.ts'
import type { SchedulingMeasurement, SchedulingMemory } from './types.ts'

function memory(): SchedulingMemory {
  const { heapUsed, external, arrayBuffers, rss } = process.memoryUsage()
  return { heapUsed, external, arrayBuffers, rss }
}

function call(index: number, name: string, args: Record<string, string>): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(`scheduled-${index}`), name, arguments: JSON.stringify(args) }
}

const entries = {
  '@deepseek-ai/dsh-tools': import.meta.resolve('@deepseek-ai/dsh-tools'),
  '@deepseek-ai/dsh-tool-registry-native': import.meta.resolve('@deepseek-ai/dsh-tool-registry-native'),
  '@deepseek-ai/dsh-system-prompt': import.meta.resolve('@deepseek-ai/dsh-system-prompt'),
  '@deepseek-ai/dsh-session-projection': import.meta.resolve('@deepseek-ai/dsh-session-projection'),
  '@deepseek-ai/dsh-tool-fs-search': import.meta.resolve('@deepseek-ai/dsh-tool-fs-search'),
  '@deepseek-ai/dsh-subprocess-local': import.meta.resolve('@deepseek-ai/dsh-subprocess-local'),
  '@deepseek-ai/dsh-working-directory': import.meta.resolve('@deepseek-ai/dsh-working-directory'),
  '@deepseek-ai/cordis': import.meta.resolve('@deepseek-ai/cordis'),
}
assertBuiltBenchmarkRuntime(import.meta.url, entries)

/** Hash every runtime chunk in the owning tools package, not only its entry facade. */
async function packageHashes(entry: string): Promise<Readonly<Record<string, string>>> {
  const directory = dirname(fileURLToPath(entry))
  const hashes: Record<string, string> = {}
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.js')).sort()) {
    hashes[name] = createHash('sha256').update(await readFile(join(directory, name))).digest('hex')
  }
  return hashes
}

async function fingerprints(): Promise<SchedulingMeasurement['runtime']> {
  return {
    workerSha256: createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex'),
    toolsLibSha256: await packageHashes(entries['@deepseek-ai/dsh-tools']),
    searchLibSha256: await packageHashes(entries['@deepseek-ai/dsh-tool-fs-search']), entries,
  }
}

/** Start real providers and an idle Agent without sending a model request. */
async function mountGlob(ctx: Context, root: string): Promise<Agent> {
  const [agent, loop, llm, sessions, files, subprocess, directory, search] = await Promise.all([
    import('@deepseek-ai/dsh-agent'), import('@deepseek-ai/dsh-agent-loop'), import('@deepseek-ai/dsh-llm'),
    import('@deepseek-ai/dsh-session'), import('@deepseek-ai/dsh-fs-local'), import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-working-directory'), import('@deepseek-ai/dsh-tool-fs-search'),
  ])
  await ctx.plugin(llm.default)
  await ctx.plugin(sessions.default)
  await ctx.plugin(files.default, { cwd: root })
  await ctx.plugin(directory.default, { defaultDirectory: root })
  await ctx.plugin(subprocess.default)
  await ctx.plugin(search, { sampleOverCapGlobResults: false, globMaxResults: GLOB_FILES + 1 })
  await ctx.plugin(agent.default)
  await ctx.plugin(loop.default, { agents: [] })
  return ctx.agentLoop.create(brandString<SessionId>('scheduling-benchmark'), { provider: 'unused', model: 'unused' }, { cwd: root })
}

function verifyGlob(result: ToolBatchResult, expected: readonly string[]): void {
  for (const item of result.results) {
    const value = item.result.value
    if (item.result.isError || value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)
      || !Array.isArray(value.paths) || JSON.stringify([...value.paths].sort()) !== JSON.stringify(expected)) {
      throw new Error('Shipped glob did not return the complete fixed tree')
    }
  }
}

/** Count provider calls in a separate validation batch after every measured memory endpoint. */
async function verifyGlobProviders(
  ctx: Context, agent: Agent, inputs: readonly ToolCallBlock[], signal: AbortSignal, expected: readonly string[],
): Promise<NonNullable<SchedulingMeasurement['verificationCounts']>> {
  const subprocess = ctx.subprocess
  const directory = ctx.workingDirectory
  const spawn = subprocess.spawn.bind(subprocess)
  const ensure = directory.ensure.bind(directory)
  let subprocessSpawns = 0
  let directoryChecks = 0
  subprocess.spawn = (spec) => { subprocessSpawns++; return spawn(spec) }
  directory.ensure = (...args) => { directoryChecks++; return ensure(...args) }
  try {
    const result = await ctx.tools.execute({ calls: inputs, signal, agent, maxParallelToolCalls: DUPLICATE_CALLS })
    verifyGlob(result, expected)
    if (directoryChecks !== DUPLICATE_CALLS) throw new Error('Glob did not independently check each caller directory')
    return { directoryChecks, subprocessSpawns }
  } finally {
    subprocess.spawn = spawn
    directory.ensure = ensure
  }
}

async function measure(scenario: SchedulingScenario, mode: SchedulingMode, root: string): Promise<SchedulingMeasurement> {
  const runtime = await fingerprints()
  const ctx = new Context()
  const signal = AbortSignal.timeout(30_000)
  let acquisitions = 0
  let preparations = 0
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService, mode === 'on' ? { resourceScheduling: true, singleflight: true } : {})
    await ctx.plugin(NativeRegistry)
    const acquire = async (file: string, signal: AbortSignal): Promise<string> => {
      acquisitions++
      return readFile(join(root, file), { encoding: 'utf8', signal })
    }
    ctx.tools.register(defineTool({
      name: 'benchmark_noop', description: 'Return a fixed benchmark value.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      isConcurrencySafe: () => true,
      async execute() { return 'ok' },
    }))
    ctx.tools.register(defineTool({
      name: 'benchmark_read', description: 'Read one fixed-root synthetic text file.',
      parameters: { file: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      accessMode: 'read', lockKeys: args => [join(root, args.file)], isConcurrencySafe: () => true,
      execute: (args, exec) => acquire(args.file, exec.signal),
      async prepareRead(args) {
        preparations++
        return { scope: acquire, key: root, run: signal => acquire(args.file, signal) }
      },
    }))
    ctx.tools.register(defineTool({
      name: 'benchmark_write', description: 'Write one fixed-root synthetic text file.',
      parameters: { file: { type: 'string', required: true }, content: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      accessMode: 'write', lockKeys: args => [join(root, args.file)],
      async execute(args, exec) {
        await writeFile(join(root, args.file), args.content, { signal: exec.signal })
        return 'written'
      },
    }))
    let agent: Agent | undefined
    const globPaths = Array.from({ length: GLOB_FILES }, (_, index) => join('tree', `group-${index % 5}`, `file-${String(index).padStart(3, '0')}.txt`)).sort()
    if (scenario === 'glob-duplicate') {
      for (let group = 0; group < 5; group++) await mkdir(join(root, 'tree', `group-${group}`), { recursive: true })
      const fixedTime = new Date('2026-01-01T00:00:00.000Z')
      await Promise.all(globPaths.map(async (path) => {
        await writeFile(join(root, path), 'fixture\n')
        await utimes(join(root, path), fixedTime, fixedTime)
      }))
      agent = await mountGlob(ctx, root)
    } else {
      await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(root, `read-${index}.txt`), FILE_TEXT)))
    }
    const inputs = scenario === 'mixed-seven' ? [
      ...Array.from({ length: 5 }, (_, index) => call(index, 'benchmark_read', { file: `read-${index}.txt` })),
      ...Array.from({ length: 2 }, (_, index) => call(index + 5, 'benchmark_write', { file: `write-${index}.txt`, content: FILE_TEXT })),
    ] : scenario === 'duplicate-read'
      ? Array.from({ length: DUPLICATE_CALLS }, (_, index) => call(index, 'benchmark_read', { file: 'read-0.txt' }))
      : scenario === 'glob-duplicate'
        ? Array.from({ length: DUPLICATE_CALLS }, (_, index) => call(index, 'glob', { pattern: '**/*.txt', path: 'tree' }))
        : [call(0, 'benchmark_noop', {})]
    let last: ToolBatchResult | undefined
    global.gc?.()
    const before = memory()
    const cpuStart = process.cpuUsage()
    const start = performance.now()
    const iterations = scenario === 'noop' ? NOOP_CALLS : 1
    for (let index = 0; index < iterations; index++) {
      last = await ctx.tools.execute({ calls: inputs, signal, maxParallelToolCalls: 10, ...agent === undefined ? {} : { agent } })
    }
    const wallMs = performance.now() - start
    const cpu = process.cpuUsage(cpuStart)
    global.gc?.()
    const retained = memory()
    const peakRssMiB = process.resourceUsage().maxRSS / 1024
    if (last === undefined || last.results.length !== inputs.length || last.results.some(item => item.result.isError)) {
      throw new Error('Scheduling worker did not return its complete successful batch')
    }
    if (last.results.some((item, index) => item.callId !== inputs[index]?.id)) throw new Error('Scheduling worker result order changed')
    if (scenario === 'mixed-seven') {
      for (let index = 0; index < 2; index++) {
        if (await readFile(join(root, `write-${index}.txt`), 'utf8') !== FILE_TEXT) throw new Error('Scheduling write verification failed')
      }
    }
    const reads = scenario === 'mixed-seven' ? 5 : scenario === 'duplicate-read' ? DUPLICATE_CALLS : 0
    for (const item of last.results.slice(0, reads)) {
      if (item.result.content.length !== 1 || item.result.content[0]?.type !== 'text' || item.result.content[0].text !== FILE_TEXT) {
        throw new Error('Scheduling read verification failed')
      }
    }
    let verificationCounts: SchedulingMeasurement['verificationCounts'] = null
    if (agent !== undefined) {
      verifyGlob(last, globPaths)
      verificationCounts = await verifyGlobProviders(ctx, agent, inputs, signal, globPaths)
    }
    return {
      scenario, mode, environment: {
        platform: process.platform, architecture: process.arch, node: process.versions.node,
        v8: process.versions.v8, cpuModel: cpus()[0]?.model ?? 'unknown', parallelism: availableParallelism(),
      },
      wallMs, cpuMs: (cpu.user + cpu.system) / 1000, peakRssMiB, before, retained,
      retainedDelta: {
        heapUsed: retained.heapUsed - before.heapUsed, external: retained.external - before.external,
        arrayBuffers: retained.arrayBuffers - before.arrayBuffers, rss: retained.rss - before.rss,
      },
      calls: inputs.length * iterations,
      acquisitions: scenario === 'glob-duplicate' ? null : acquisitions,
      preparations: scenario === 'glob-duplicate' ? null : preparations,
      verificationCounts, runtime,
    }
  } finally { await ctx.fiber.dispose() }
}

const scenario = process.argv[2]
const mode = process.argv[3]
const root = process.argv[4]
if (!SCENARIOS.some(value => value === scenario) || !MODES.some(value => value === mode) || root === undefined || !isAbsolute(root)) {
  throw new Error('usage: tool-scheduling.worker.js <scenario> <off|on> <absolute-private-root>')
}
console.log(JSON.stringify(await measure(scenario as SchedulingScenario, mode as SchedulingMode, root)))
