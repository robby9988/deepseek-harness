/** Local diagnostic: compare two release-built addons, without a performance budget. */
import { deepStrictEqual } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { applyHunksJs } from '../src/apply.ts'
import type { ApplyHunksResult, PatchHunk } from '../src/types.ts'

type ApplyHunks = (before: string, hunks: readonly PatchHunk[]) => ApplyHunksResult
interface Input { before: string; hunks: PatchHunk[] }
interface Workload extends Input { name: string; iterations: number }

const [baselineArgument, candidateArgument] = process.argv.slice(2)
if (!baselineArgument || !candidateArgument) {
  throw new Error('Usage: node --experimental-transform-types packages/fs/fs-patch/tests/native-comparison.perf.ts BASELINE.node CANDIDATE.node')
}
const require = createRequire(import.meta.url)
function loadAddon(argument: string): { apply: ApplyHunks; sha256: string } {
  const path = resolve(argument)
  const addon = require(path) as { applyHunks?: ApplyHunks }
  if (typeof addon.applyHunks !== 'function') throw new Error(`Missing applyHunks export: ${path}`)
  return { apply: addon.applyHunks, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
}
const baseline = loadAddon(baselineArgument)
const candidate = loadAddon(candidateArgument)
const seed = 0x5eed2026
let state = seed
function random(limit: number): number {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return state % limit
}
function hunk(oldLines: string[], newLines: string[], options: Partial<PatchHunk> = {}): PatchHunk {
  return { lineNumber: 2, oldLines, newLines, isEndOfFile: false, ...options }
}

function differentialInput(index: number): Input {
  const mode = index % 16
  const count = mode === 15 ? 256 + random(256) : random(49)
  const plain = Array.from({ length: count }, (_, line) => `value ${line} "text" - 中文🙂`)
  const style = random(7)
  const lines = plain.map((line) => {
    if (style === 1) return `${line}\t `
    if (style === 2) return ` \t${line}`
    if (style === 3) return `\u000b${line}\u000b`
    if (style === 4) return `\u0085${line}\u3000`
    if (style === 5) return ` ${line.replaceAll('"', '“').replace(' - ', ' — ')} `
    if (style === 6) return `${line}\r`
    return line
  })
  const before = lines.join('\n') + '\n'.repeat(random(3))
  const start = random(Math.max(1, count))
  const length = 1 + random(3)
  const replacement = Array.from({ length: random(4) }, (_, line) => `new ${index}:${line} 末🙂`)
  let hunks: PatchHunk[]
  switch (mode) {
    case 0: hunks = []; break
    case 1: hunks = [hunk([], replacement)]; break
    case 2: hunks = [hunk(lines.slice(start, start + length), replacement)]; break
    case 3: hunks = [hunk(plain.slice(start, start + length), replacement)]; break
    case 4: hunks = [hunk(['missing old line', ''], replacement)]; break
    case 5: hunks = [hunk([], replacement, { context: 'missing anchor' })]; break
    case 6: hunks = [hunk(plain.slice(1, 3), replacement, { context: plain[0] ?? 'missing anchor' })]; break
    case 7: hunks = [hunk(plain.slice(-1), replacement, { isEndOfFile: true })]; break
    case 8:
      hunks = [
        hunk(plain.slice(Math.max(0, count - 3), Math.max(0, count - 1)), ['first']),
        hunk(plain.slice(-5), ['overlap'], { lineNumber: 8, isEndOfFile: true }),
      ]
      break
    case 9: hunks = [hunk([...plain.slice(start, start + length), ''], [...replacement, ''])]; break
    case 10: hunks = [hunk(lines, [])]; break
    case 11: hunks = [hunk([], ['first']), hunk([], ['second']), hunk([], [''])]; break
    case 12: hunks = [hunk([''], [])]; break
    case 13: hunks = [hunk(plain.slice(start, start + length), ['末🙂', ''])]; break
    case 14: hunks = [hunk([], [], { context: plain[0] ?? '' })]; break
    default:
      hunks = Array.from({ length: 12 + random(2) }, (_, step) => {
        const offset = step * 16
        return hunk(plain.slice(offset, offset + 2), [`updated ${step}`], { lineNumber: 2 + step * 4 })
      })
  }
  return { before, hunks }
}

let successes = 0
const corpusSize = 4096
for (let index = 0; index < corpusSize; index++) {
  const input = differentialInput(index)
  const expected = applyHunksJs(input.before, input.hunks)
  deepStrictEqual(baseline.apply(input.before, input.hunks), expected, `baseline corpus case ${index}`)
  deepStrictEqual(candidate.apply(input.before, input.hunks), expected, `candidate corpus case ${index}`)
  if (expected.ok) successes++
}

function sourceLines(count: number): string[] {
  return Array.from({ length: count }, (_, line) => `const value_${line} = compute(${line}, "synthetic input");`)
}
const small = sourceLines(64)
const medium = sourceLines(5000)
const large = sourceLines(20000)
const normalizedPlain = sourceLines(3000)
const normalized = normalizedPlain.map(line => `  ${line.replaceAll('"', '“')}   `)
const overlap = sourceLines(2000)
const workloads: Workload[] = [
  { name: '64 lines / one exact hunk', before: small.join('\n'), hunks: [hunk(small.slice(32, 33), ['changed'])], iterations: 8000 },
  { name: '5000 lines / one exact tail hunk', before: medium.join('\n'), hunks: [hunk(medium.slice(4900, 4902), ['changed'])], iterations: 400 },
  {
    name: '5000 lines / 40 indexed exact hunks', before: medium.join('\n'), iterations: 200,
    hunks: Array.from({ length: 40 }, (_, step) => hunk(medium.slice(55 + step * 120, 57 + step * 120), [`changed ${step}`])),
  },
  {
    name: '3000 lines / 20 punctuation-normalized hunks', before: normalized.join('\n'), iterations: 50,
    hunks: Array.from({ length: 20 }, (_, step) => hunk(normalizedPlain.slice(40 + step * 140, 42 + step * 140), [`changed ${step}`])),
  },
  { name: '20000 lines / no hunks', before: large.join('\n'), hunks: [], iterations: 80 },
  {
    name: '2000 lines / overlapping EOF hunks', before: overlap.join('\n'), iterations: 1200,
    hunks: [hunk(overlap.slice(1995, 1998), ['first']), hunk(overlap.slice(1990), ['last'], { isEndOfFile: true })],
  },
  { name: '5000 lines / unmatched hunk', before: medium.join('\n'), hunks: [hunk(['absent'], ['changed'])], iterations: 400 },
]

let checksum = 0
function sample(apply: ApplyHunks, workload: Workload): number {
  const start = performance.now()
  for (let iteration = 0; iteration < workload.iterations; iteration++) {
    const result = apply(workload.before, workload.hunks)
    checksum += result.ok ? result.after.length : result.failure.searchStart
  }
  return (performance.now() - start) / workload.iterations
}
function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
}
const warmupCalls = 8
const sampleCount = 11
const timings = workloads.map((workload) => {
  const expected = applyHunksJs(workload.before, workload.hunks)
  deepStrictEqual(baseline.apply(workload.before, workload.hunks), expected, `baseline ${workload.name}`)
  deepStrictEqual(candidate.apply(workload.before, workload.hunks), expected, `candidate ${workload.name}`)
  for (let iteration = 0; iteration < warmupCalls; iteration++) {
    baseline.apply(workload.before, workload.hunks)
    candidate.apply(workload.before, workload.hunks)
  }
  const baselineMs: number[] = []
  const candidateMs: number[] = []
  for (let index = 0; index < sampleCount; index++) {
    if (index % 2 === 0) {
      baselineMs.push(sample(baseline.apply, workload))
      candidateMs.push(sample(candidate.apply, workload))
    } else {
      candidateMs.push(sample(candidate.apply, workload))
      baselineMs.push(sample(baseline.apply, workload))
    }
  }
  const baselineMedianMs = median(baselineMs)
  const candidateMedianMs = median(candidateMs)
  return {
    workload: workload.name, iterationsPerSample: workload.iterations,
    baselineMedianMs, candidateMedianMs, baselineOverCandidate: baselineMedianMs / candidateMedianMs,
    baselineMs, candidateMs,
  }
})
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  baselineSha256: baseline.sha256, candidateSha256: candidate.sha256,
  differential: { seed, cases: corpusSize, successes, failures: corpusSize - successes },
  measurement: {
    unit: 'milliseconds per call', sampleCount, warmupCalls,
    boundary: 'Direct compiled addon call, including N-API conversion and returned result consumption',
    exclusions: 'No filesystem I/O, parsing, dispatcher, build time, memory measurement, or fixed performance budget',
  },
  timings, checksum,
}, null, 2))
