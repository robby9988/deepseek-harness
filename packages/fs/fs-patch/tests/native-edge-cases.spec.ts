import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it } from 'vitest'
import { applyHunksJs } from '../src/apply.ts'
import type { ApplyHunksResult, PatchHunk } from '../src/types.ts'

const nativeAvailable = existsSync(new URL('../native/dsh_fs_patch_native.node', import.meta.url))
let nativeApply: (before: string, hunks: readonly PatchHunk[]) => ApplyHunksResult

// This suite requires `pnpm --filter @deepseek-ai/dsh-fs-patch build:native`; absence is an explicit skip.
describe.skipIf(!nativeAvailable)('compiled applyHunks native parity', () => {
  beforeAll(() => {
    const addon = createRequire(import.meta.url)('../native/dsh_fs_patch_native.node') as { applyHunks?: typeof nativeApply }
    if (typeof addon.applyHunks !== 'function') throw new Error('Native addon does not export applyHunks')
    nativeApply = addon.applyHunks
  })

  it.each(['\u000bfoo', 'foo\u000b', '\u000bfoo\u000b'])('matches vertical-tab whitespace in %j', (line) => {
    const hunks: PatchHunk[] = [{ lineNumber: 2, oldLines: ['foo'], newLines: ['bar'], isEndOfFile: false }]
    expect(nativeApply(`${line}\n`, hunks)).toEqual({ ok: true, after: 'bar\n' })
  })

  it('matches JS on Unicode whitespace, smart punctuation, CR, and overlapping EOF hunks', () => {
    const cases: Array<{ before: string; hunks: PatchHunk[] }> = [
      {
        before: '\u3000const a = \u201chello\u201d \u2014 1\u00A0\nnext\n',
        hunks: [{
          lineNumber: 3,
          oldLines: ['const a = "hello" - 1'],
          newLines: ['const a = "world"'],
          isEndOfFile: false,
        }],
      },
      {
        before: 'a\r\nb\r\nc\r\n',
        hunks: [{ lineNumber: 2, oldLines: ['b'], newLines: ['B'], isEndOfFile: false }],
      },
      {
        before: Array.from({ length: 12 }, (_, i) => `L${i}`).join('\n') + '\n',
        hunks: [
          { lineNumber: 2, oldLines: ['L8', 'L9'], newLines: ['X8'], isEndOfFile: false },
          { lineNumber: 6, oldLines: ['L7', 'L8', 'L9', 'L10', 'L11'], newLines: ['TAIL'], isEndOfFile: true },
        ],
      },
      {
        before: '',
        hunks: [{ lineNumber: 2, oldLines: [], newLines: ['first'], isEndOfFile: false }],
      },
    ]
    for (const c of cases) {
      expect(nativeApply(c.before, c.hunks)).toEqual(applyHunksJs(c.before, c.hunks))
    }
  })

  it('matches JS identically on 5000-line 40-hunk indexed lookup workload', () => {
    const before = Array.from({ length: 5000 }, (_, i) =>
      i % 10 === 5 ? `  // Note \u2014 item ${i} \u201cq\u201d` : `  const v_${i} = f(${i})   `,
    ).join('\n') + '\n'
    const hunks: PatchHunk[] = Array.from({ length: 40 }, (_, h) => {
      const idx = 55 + h * 120
      return {
        lineNumber: 3 + h * 4,
        oldLines: [
          `// Note - item ${idx} "q"`,
          `const v_${idx + 1} = f(${idx + 1})`,
        ],
        newLines: [`  // updated ${idx}`, `  const v_${idx + 1} = g(${idx + 1})`],
        isEndOfFile: false,
      }
    })
    const rustRes = nativeApply(before, hunks)
    const jsRes = applyHunksJs(before, hunks)
    expect(rustRes).toEqual(jsRes)
    expect(rustRes.ok).toBe(true)
  })
})
