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

  it.each([11, 12])('keeps exact-pass and complete-pattern priority with %i hunks', (count) => {
    const lines = Array.from({ length: 320 }, (_, index) => `line-${index}`)
    lines[0] = ' needle '
    lines[100] = 'needle'
    lines[150] = 'prefix'
    lines[250] = 'prefix'
    lines[251] = 'suffix'
    const tails = Array.from({ length: count - 2 }, (_, index) => `tail-${index}`)
    const hunks: PatchHunk[] = [
      { lineNumber: 2, oldLines: ['needle'], newLines: ['exact'], isEndOfFile: false },
      { lineNumber: 5, oldLines: ['prefix', 'suffix'], newLines: ['pair'], isEndOfFile: false },
      ...tails.map(line => ({ lineNumber: 10, oldLines: [], newLines: [line], isEndOfFile: false })),
    ]
    const before = `${lines.join('\n')}\n`
    const expected = [...lines]
    expected[100] = 'exact'
    expected.splice(250, 2, 'pair')
    expected.push(...tails)
    const result = nativeApply(before, hunks)
    expect(result).toEqual({ ok: true, after: `${expected.join('\n')}\n` })
    expect(result).toEqual(applyHunksJs(before, hunks))
  })

  it.each<{
    name: string
    before: string
    hunks: PatchHunk[]
    after: string
  }>([
    {
      name: 'a retained empty source line without hunks',
      before: 'a\n\n',
      hunks: [],
      after: 'a\n',
    },
    {
      name: 'an empty source line without hunks',
      before: '\n',
      hunks: [],
      after: '',
    },
    {
      name: 'deletion of every source line',
      before: 'a\nb\nc\n',
      hunks: [{ lineNumber: 2, oldLines: ['a', 'b', 'c'], newLines: [], isEndOfFile: false }],
      after: '',
    },
    {
      name: 'multibyte replacement with a terminal empty line',
      before: 'a\nb\n',
      hunks: [{ lineNumber: 2, oldLines: ['b'], newLines: ['末🙂', ''], isEndOfFile: false }],
      after: 'a\n末🙂\n',
    },
    {
      name: 'ordered insertions before a retained empty source line',
      before: 'a\n\n',
      hunks: [
        { lineNumber: 2, oldLines: [], newLines: ['first'], isEndOfFile: false },
        { lineNumber: 4, oldLines: [], newLines: ['second'], isEndOfFile: false },
      ],
      after: 'a\nfirst\nsecond\n',
    },
    {
      name: 'an insertion whose only line is empty',
      before: '',
      hunks: [{ lineNumber: 2, oldLines: [], newLines: [''], isEndOfFile: false }],
      after: '',
    },
  ])('reconstructs $name', ({ before, hunks, after }) => {
    const result = nativeApply(before, hunks)
    expect(result).toEqual({ ok: true, after })
    expect(result).toEqual(applyHunksJs(before, hunks))
  })
})
