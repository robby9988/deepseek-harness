import { describe, expect, it } from 'vitest'
import { applyHunks, applyHunksJs } from '../src/apply.ts'
import type { PatchHunk } from '../src/types.ts'

describe('applyHunks native vs JS parity & edge cases', () => {
  it('preserves unpaired UTF-16 surrogates losslessly via automatic JS fallback', () => {
    const before = 'line1\nvalue = "\uD800"\nline3\n'
    const hunks: PatchHunk[] = [{
      lineNumber: 2,
      oldLines: ['value = "\uD800"'],
      newLines: ['value = "\uD800_ok"'],
      isEndOfFile: false,
    }]
    const res = applyHunks(before, hunks)
    expect(res).toEqual(applyHunksJs(before, hunks))
    expect(res.ok && res.after).toBe('line1\nvalue = "\uD800_ok"\nline3\n')
  })

  it('respects dynamic FAST_ANYTHING_DISABLE toggling at runtime', () => {
    const before = 'a\nb\nc\n'
    const hunks: PatchHunk[] = [{ lineNumber: 2, oldLines: ['b'], newLines: ['B'], isEndOfFile: false }]
    const prev = process.env.FAST_ANYTHING_DISABLE
    try {
      process.env.FAST_ANYTHING_DISABLE = '1'
      expect(applyHunks(before, hunks)).toEqual({ ok: true, after: 'a\nB\nc\n' })
      delete process.env.FAST_ANYTHING_DISABLE
      expect(applyHunks(before, hunks)).toEqual({ ok: true, after: 'a\nB\nc\n' })
    } finally {
      if (prev === undefined) delete process.env.FAST_ANYTHING_DISABLE
      else process.env.FAST_ANYTHING_DISABLE = prev
    }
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
      expect(applyHunks(c.before, c.hunks)).toEqual(applyHunksJs(c.before, c.hunks))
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
    const rustRes = applyHunks(before, hunks)
    const jsRes = applyHunksJs(before, hunks)
    expect(rustRes).toEqual(jsRes)
    expect(rustRes.ok).toBe(true)
  })
})
