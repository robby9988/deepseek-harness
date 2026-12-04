import { performance } from 'node:perf_hooks'
import { applyHunks, parsePatch } from '../packages/fs/fs-patch/lib/index.js'

function makeLargeSource(lineCount, seed) {
  const lines = []
  for (let i = 0; i < lineCount; i++) {
    if (i % 40 === 0) {
      lines.push(`export function handler_${seed}_${i}(input: string, count: number): string {`)
    } else if (i % 40 === 39) {
      lines.push(`}`)
    } else if (i % 10 === 5) {
      lines.push(`  // Note \u2014 process item ${i} with \u201cquoted\u201d value`)
    } else {
      lines.push(`  const value_${i} = computeStep_${i % 17}(input, count + ${i})   `)
    }
  }
  return lines.join('\n') + '\n'
}

function buildWorkloads() {
  const workloads = []

  // Workload 1: Large file (2500 lines), 12 hunks requiring trailing/leading whitespace + punctuation normalization passes
  const doc1 = makeLargeSource(2500, 1)
  const hunks1 = []
  for (let h = 0; h < 12; h++) {
    const base = 160 + h * 190
    hunks1.push({
      lineNumber: 3 + h * 8,
      context: `export function handler_1_${Math.floor(base / 40) * 40}(input: string, count: number): string {`,
      oldLines: [
        `const value_${base + 1} = computeStep_${(base + 1) % 17}(input, count + ${base + 1})`,
        `const value_${base + 2} = computeStep_${(base + 2) % 17}(input, count + ${base + 2})`,
        `const value_${base + 3} = computeStep_${(base + 3) % 17}(input, count + ${base + 3})`,
      ],
      newLines: [
        `  const value_${base + 1} = computeStepFast_${(base + 1) % 17}(input, count + ${base + 1})`,
        `  const value_${base + 2} = computeStepFast_${(base + 2) % 17}(input, count + ${base + 2})`,
        `  const value_${base + 3} = computeStepFast_${(base + 3) % 17}(input, count + ${base + 3})`,
      ],
      isEndOfFile: false,
    })
  }
  workloads.push({ name: 'ws-norm-12-hunks', before: doc1, hunks: hunks1 })

  // Workload 2: Large file (3000 lines), punctuation normalization pass (em-dash / curly quotes)
  const doc2 = makeLargeSource(3000, 2)
  const hunks2 = []
  for (let h = 0; h < 8; h++) {
    const target = 205 + h * 320
    hunks2.push({
      lineNumber: 5 + h * 6,
      oldLines: [
        `  // Note - process item ${target} with "quoted" value`,
        `  const value_${target + 1} = computeStep_${(target + 1) % 17}(input, count + ${target + 1})`,
      ],
      newLines: [
        `  // Note - updated item ${target}`,
        `  const value_${target + 1} = computeStepV2_${(target + 1) % 17}(input, count + ${target + 1})`,
      ],
      isEndOfFile: false,
    })
  }
  workloads.push({ name: 'punct-norm-8-hunks', before: doc2, hunks: hunks2 })

  // Workload 3: Exact match + EOF hunk + pure insertion
  const doc3 = makeLargeSource(2000, 3)
  const hunks3 = [
    {
      lineNumber: 3,
      oldLines: [
        `  const value_101 = computeStep_${101 % 17}(input, count + 101)   `,
        `  const value_102 = computeStep_${102 % 17}(input, count + 102)   `,
      ],
      newLines: [
        `  const value_101 = fast(101)`,
        `  const value_102 = fast(102)`,
      ],
      isEndOfFile: false,
    },
    {
      lineNumber: 12,
      oldLines: [],
      newLines: ['// appended footer'],
      isEndOfFile: false,
    },
    {
      lineNumber: 20,
      oldLines: ['}'],
      newLines: ['  return input', '}'],
      isEndOfFile: true,
    },
  ]
  workloads.push({ name: 'exact-and-eof', before: doc3, hunks: hunks3 })

  // Workload 4: Unmatched hunk (exercises full 4-pass scan to end of file)
  const doc4 = makeLargeSource(1800, 4)
  const hunks4 = [
    {
      lineNumber: 4,
      oldLines: [
        '  const nonExistentLineA = 1',
        '  const nonExistentLineB = 2',
      ],
      newLines: ['  const replaced = 3'],
      isEndOfFile: false,
    },
  ]
  workloads.push({ name: 'unmatched-full-scan', before: doc4, hunks: hunks4 })

  // Also exercise parsePatch once to verify parser integration
  const samplePatch = [
    '*** Begin Patch',
    '*** Update File: demo.ts',
    '@@ export function handler_3_400(input: string, count: number): string {',
    '   const value_401 = computeStep_10(input, count + 401)',
    '-  const value_402 = computeStep_11(input, count + 402)',
    '+  const value_402 = computeStepFast_11(input, count + 402)',
    '*** End Patch',
  ].join('\n')
  const ops = parsePatch(samplePatch)
  if (ops[0]?.kind === 'update') {
    workloads.push({ name: 'parsed-patch', before: doc3, hunks: ops[0].hunks })
  }

  return workloads
}

const workloads = buildWorkloads()
const iterations = Number(process.env.BENCH_ITERS ?? 25)
const t0 = performance.now()
let okCount = 0
let failCount = 0
let totalBytes = 0

for (let iter = 0; iter < iterations; iter++) {
  for (const w of workloads) {
    const res = applyHunks(w.before, w.hunks)
    if (res.ok) {
      okCount++
      totalBytes += res.after.length
    } else {
      failCount++
    }
  }
}

const elapsedMs = performance.now() - t0
console.log(JSON.stringify({ iterations, okCount, failCount, totalBytes }))
