import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { resolveCompactionConfig, type OutputCompactionConfig } from '../src/compact/config.ts'
import {
  compactDuplicateLines,
  compactGitDiff,
  compactJson,
  compactTestOutput,
  compactText,
} from '../src/compact/compactors.ts'
import {
  countTextBytes,
  formatCompactionBanner,
  mergeAdjacentText,
  prepareContent,
} from '../src/compact/pipeline.ts'

function baseConfig(overrides: Partial<OutputCompactionConfig> = {}): OutputCompactionConfig {
  return {
    enabled: true,
    stripTerminalControl: true,
    minBytes: 64,
    minSavingsRatio: 0.3,
    jsonMaxArrayItems: 4,
    jsonMaxStringChars: 32,
    diffMaxHunkLines: 10,
    duplicateMinRepeat: 3,
    ...overrides,
  }
}

describe('resolveCompactionConfig', () => {
  it('resolves omitted config and omitted strategy flags explicitly', () => {
    expect(resolveCompactionConfig()).toEqual({
      enabled: false,
      stripTerminalControl: false,
      minBytes: 4096,
      minSavingsRatio: 0.3,
      jsonMaxArrayItems: 6,
      jsonMaxStringChars: 512,
      diffMaxHunkLines: 120,
      duplicateMinRepeat: 3,
      strategies: {
        gitDiff: true,
        testOutput: true,
        json: true,
        duplicateLines: true,
      },
    })
    expect(resolveCompactionConfig(baseConfig()).strategies).toEqual({
      gitDiff: true,
      testOutput: true,
      json: true,
      duplicateLines: true,
    })
    expect(resolveCompactionConfig(baseConfig({
      strategies: { gitDiff: false, testOutput: false, json: false, duplicateLines: false },
    })).strategies).toEqual({
      gitDiff: false,
      testOutput: false,
      json: false,
      duplicateLines: false,
    })
  })

  it('rejects invalid numeric bounds and ratios loudly', () => {
    expect(() => resolveCompactionConfig(baseConfig({ minBytes: -1 }))).toThrow(/minBytes/)
    expect(() => resolveCompactionConfig(baseConfig({ minBytes: 1.5 }))).toThrow(/minBytes/)
    expect(() => resolveCompactionConfig(baseConfig({ minSavingsRatio: 0 }))).toThrow(/minSavingsRatio/)
    expect(() => resolveCompactionConfig(baseConfig({ minSavingsRatio: 1 }))).toThrow(/minSavingsRatio/)
    expect(() => resolveCompactionConfig(baseConfig({ minSavingsRatio: Number.NaN }))).toThrow(/minSavingsRatio/)
    expect(() => resolveCompactionConfig(baseConfig({ jsonMaxArrayItems: 1 }))).toThrow(/jsonMaxArrayItems/)
    expect(() => resolveCompactionConfig(baseConfig({ jsonMaxStringChars: 31 }))).toThrow(/jsonMaxStringChars/)
    expect(() => resolveCompactionConfig(baseConfig({ diffMaxHunkLines: 9 }))).toThrow(/diffMaxHunkLines/)
    expect(() => resolveCompactionConfig(baseConfig({ duplicateMinRepeat: 1 }))).toThrow(/duplicateMinRepeat/)
  })
})

describe('compactGitDiff', () => {
  it('returns null for non-diff text or diffs without hunk/file markers', () => {
    expect(compactGitDiff('ordinary output', 10)).toBeNull()
    expect(compactGitDiff('mentions diff --git in prose only', 10)).toBeNull()
    expect(compactGitDiff('diff --git a/a.ts b/a.ts\nindex 1..2', 10)).toBeNull()
  })

  it('folds lockfiles, generated files, and oversized source hunks while keeping normal hunks intact', () => {
    const lockBody = Array.from({ length: 20 }, (_, i) => i % 2 === 0 ? `+pkg-${i}: 1.0.${i}` : `-pkg-${i}: 0.9.${i}`).join('\n')
    const bigHunk = Array.from({ length: 16 }, (_, i) => i % 3 === 0 ? `+added line ${i}` : i % 3 === 1 ? `-removed line ${i}` : ` context ${i}`).join('\n')
    const diff = [
      'preamble summary',
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      'index 111..222 100644',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '@@ -1,10 +1,10 @@',
      lockBody,
      'diff --git a/dist/app.min.js b/dist/app.min.js',
      '--- a/dist/app.min.js',
      '+++ b/dist/app.min.js',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'Binary files a/assets/logo.png and b/assets/logo.png differ',
      'diff --git "src/small.ts"',
      '--- a/src/small.ts',
      '+++ b/src/small.ts',
      '@@ -1,2 +1,2 @@',
      '-const a = 1',
      '+const a = 2',
      'diff --git a/src/big.ts b/src/big.ts',
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1,16 +1,16 @@',
      bigHunk,
      '@@ -40,2 +40,2 @@',
      '-const tail = 1',
      '+const tail = 2',
    ].join('\n')

    const compacted = compactGitDiff(diff, 10)
    expect(compacted).not.toBeNull()
    expect(compacted).toContain('preamble summary')
    expect(compacted).toContain('[... generated/lockfile diff folded (+10 / -10 lines) ...]')
    expect(compacted).toContain('[... generated/lockfile diff folded (+1 / -1 lines) ...]')
    expect(compacted).toContain('Binary files a/assets/logo.png')
    expect(compacted).toContain('+const a = 2')
    expect(compacted).toContain('[... 6 diff lines folded (+2 / -2) ...]')
    expect(compacted).toContain('+const tail = 2')
  })

  it('returns null when every source diff hunk fits within diffMaxHunkLines', () => {
    const smallDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
    ].join('\n')
    expect(compactGitDiff(smallDiff, 10)).toBeNull()
  })
})

describe('compactTestOutput', () => {
  it('folds contiguous passing tests across runners while preserving failures, diffs, and summaries', () => {
    const log = [
      ' ✓ tests/a.spec.ts > case 1',
      ' ✔ tests/a.spec.ts > case 2',
      ' PASS tests/b.spec.ts',
      '--- PASS: TestAlpha (0.01s)',
      'ok  pkg/mod 12ms',
      'test parser::ok ... ok',
      'tests/test_api.py::test_one PASSED [ 50%]',
      ' × tests/fail.spec.ts > broken case',
      'AssertionError: Expected 1 Received 2',
      ' ✓ tests/c.spec.ts > single isolated pass',
      ' ✓ tests/fail.spec.ts > PASS but FAIL inside line stays visible',
      'Tests  1 failed | 8 passed (9)',
    ].join('\n')

    const compacted = compactTestOutput(log)
    expect(compacted).toBe([
      '[... 7 passing tests folded ...]',
      ' × tests/fail.spec.ts > broken case',
      'AssertionError: Expected 1 Received 2',
      ' ✓ tests/c.spec.ts > single isolated pass',
      ' ✓ tests/fail.spec.ts > PASS but FAIL inside line stays visible',
      'Tests  1 failed | 8 passed (9)',
    ].join('\n'))
  })

  it('returns null when fewer than four passing lines are folded', () => {
    expect(compactTestOutput(' ✓ a\n ✓ b\n ✓ c\n')).toBeNull()
  })
})

describe('compactJson', () => {
  it('returns null for non-JSON, malformed braces, and already-compact small JSON', () => {
    expect(compactJson('hello', 4, 32)).toBeNull()
    expect(compactJson('{not valid json}', 4, 32)).toBeNull()
    expect(compactJson('{"a":1,"b":[1,2]}', 4, 32)).toBeNull()
  })

  it('compacts pretty-printed JSON without structural truncation when whitespace shrinks it', () => {
    const pretty = JSON.stringify({ alpha: 1, beta: [true, null] }, null, 2)
    expect(compactJson(pretty, 4, 32)).toBe('{"alpha":1,"beta":[true,null]}')
  })

  it('truncates oversized arrays and strings without splitting surrogate pairs', () => {
    const longEmoji = `${'a'.repeat(31)}😀${'tail'.repeat(12)}`
    const longAscii = 'x'.repeat(80)
    const payload = JSON.stringify({
      items: Array.from({ length: 10 }, (_, i) => ({
        index: i,
        text: i === 0 ? longEmoji : i === 1 ? longAscii : 'ok',
      })),
    })
    const compacted = compactJson(payload, 4, 32)
    expect(compacted).not.toBeNull()
    const parsed = JSON.parse(compacted!) as { items: unknown[] }
    expect(parsed.items).toHaveLength(5)
    expect(parsed.items[2]).toBe('... (6 more items omitted; total 10)')
    expect((parsed.items[0] as { text: string }).text).toBe(`${'a'.repeat(31)}... (50 more chars truncated)`)
    expect((parsed.items[1] as { text: string }).text).toBe(`${'x'.repeat(32)}... (48 more chars truncated)`)

    const rootArray = compactJson(JSON.stringify(Array.from({ length: 8 }, (_, i) => i)), 4, 32)
    expect(rootArray).toBe('[0,1,"... (4 more items omitted; total 8)",6,7]')
  })

  it('preserves __proto__ as an own key, caps recursion depth, and skips expanding strings', () => {
    const protoJson = '{"__proto__":{"polluted":true},"pad":"' + 'p'.repeat(80) + '"}'
    const protoOut = compactJson(protoJson, 4, 32)
    expect(protoOut).not.toBeNull()
    expect(protoOut).toContain('"__proto__":')
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()

    // String slightly over maxStringChars where marker would make it longer stays unchanged.
    const almost = `{"s":"${'a'.repeat(35)}"}`
    expect(compactJson(almost, 4, 32)).toBeNull()

    // Deeply nested JSON beyond MAX_JSON_DEPTH stops recursing without throwing.
    const nested = `${'['.repeat(80)}1${']'.repeat(80)}`
    expect(compactJson(nested, 4, 32)).toBeNull()
  })
})

describe('compactDuplicateLines', () => {
  it('collapses repeated normalized single lines and repeated multiline blocks while preserving line numbers', () => {
    const repeatedSingles = [
      '2026-12-25T10:00:01.001Z warn 0x1a2b at file.ts:12:4',
      '2026-12-25T10:00:02.002Z warn 0x3c4d at file.ts:12:4',
      '2026-12-25T10:00:03.003Z warn 0x5e6f at file.ts:12:4',
      'err at file.ts:10:1',
      'err at file.ts:20:2',
      'err at file.ts:30:3',
      '',
      '',
      '',
      '10:00:01 header',
      '10:00:01 body',
      '10:00:02 header',
      '10:00:02 body',
      '10:00:03 header',
      '10:00:03 body',
      'unique-1',
      'unique-2',
    ].join('\n')

    const compacted = compactDuplicateLines(repeatedSingles, 3)
    expect(compacted).toBe([
      '2026-12-25T10:00:01.001Z warn 0x1a2b at file.ts:12:4',
      '[... repeated 2 more times ...]',
      'err at file.ts:10:1',
      'err at file.ts:20:2',
      'err at file.ts:30:3',
      '',
      '',
      '',
      '10:00:01 header',
      '10:00:01 body',
      '[... block of 2 lines repeated 2 more times ...]',
      'unique-1',
      'unique-2',
    ].join('\n'))
  })

  it('returns null when repetitions stay below duplicateMinRepeat', () => {
    expect(compactDuplicateLines('a\na\nb\nc\nb\nc', 3)).toBeNull()
    expect(compactDuplicateLines('h1\nb1\nh1\nb1\nh1\nb1', 3)).toBe('h1\nb1\n[... block of 2 lines repeated 2 more times ...]')
  })
})

describe('compactText and prepareContent', () => {
  it('respects strategy toggles, matches all four strategies, and rejects matches that do not shrink byte length', () => {
    const resolved = resolveCompactionConfig(baseConfig())
    const diff = [
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '@@ -1,6 +1,6 @@',
      ...Array.from({ length: 10 }, (_, i) => `+dep-${i}: 1.0.${i}`),
    ].join('\n')
    expect(compactText(diff, resolved)?.strategy).toBe('git-diff')

    const duplicated = Array.from({ length: 6 }, (_, i) => `2026-12-25T10:00:0${i}Z warning: repeated diagnostics payload`).join('\n')
    expect(compactText(duplicated, resolved)?.strategy).toBe('duplicate-lines')

    const allOff = resolveCompactionConfig(baseConfig({
      strategies: { gitDiff: false, testOutput: false, json: false, duplicateLines: false },
    }))
    expect(compactText('a\na\na\na\n', allOff)).toBeNull()

    const dupOnly = resolveCompactionConfig(baseConfig({
      strategies: { gitDiff: false, testOutput: false, json: false, duplicateLines: true },
    }))
    // Marker text is longer than three one-char lines, so tryMatch rejects it.
    expect(compactText('a\na\na', dupOnly)).toBeNull()
  })

  it('prepares unconfigured, disabled, below-threshold, image-bearing, and low-savings inputs cleanly', () => {
    const image: ImageBlock = {
      type: 'image',
      attachment: {
        attachmentId: brandString<AttachmentId>('img-1'),
        mediaType: 'image/png',
        bytes: 128,
        width: 10,
        height: 10,
      },
    }
    const raw = [{ type: 'text' as const, text: '\x1b[31mhello\x1b[0m' }, image]

    expect(prepareContent(raw, undefined).compacted).toBe(false)
    expect(prepareContent([image], resolveCompactionConfig(baseConfig({ minBytes: 0 }))).compacted).toBe(false)

    const cleanedOnly = prepareContent(raw, resolveCompactionConfig(baseConfig({ enabled: false, stripTerminalControl: true })))
    expect(cleanedOnly.cleanedChanged).toBe(true)
    expect(cleanedOnly.compacted).toBe(false)
    expect(cleanedOnly.candidate).toEqual([{ type: 'text', text: 'hello' }, image])

    const noClean = prepareContent(raw, resolveCompactionConfig(baseConfig({ enabled: false, stripTerminalControl: false })))
    expect(noClean.cleanedChanged).toBe(false)

    // Unmatched plain text above minBytes leaves strategies empty.
    const unmatched = prepareContent(
      [{ type: 'text', text: 'plain line '.repeat(20) }],
      resolveCompactionConfig(baseConfig({ minBytes: 10 })),
    )
    expect(unmatched.compacted).toBe(false)

    // Tiny JSON savings below minSavingsRatio (0.9) is rejected.
    const lowSavings = prepareContent(
      [{ type: 'text', text: JSON.stringify({ a: 1, b: 2, c: 'short' }, null, 2) }],
      resolveCompactionConfig(baseConfig({ minBytes: 10, minSavingsRatio: 0.9 })),
    )
    expect(lowSavings.compacted).toBe(false)

    // Two blocks matching the same strategy deduplicate strategy names; non-matching blocks pass through.
    const passing = Array.from({ length: 8 }, (_, i) => ` ✓ suite/file.spec.ts > case ${i} with long label`).join('\n')
    const multi = prepareContent(
      [{ type: 'text', text: passing }, image, { type: 'text', text: passing }, { type: 'text', text: 'short' }],
      resolveCompactionConfig(baseConfig({ minBytes: 10, minSavingsRatio: 0.3 })),
    )
    expect(multi.compacted).toBe(true)
    expect(multi.strategies).toEqual(['test-output'])
    expect(formatCompactionBanner(multi.strategies, multi.rawTextBytes, multi.candidateTextBytes)).toContain('test-output')
    expect(countTextBytes(multi.candidate)).toBe(multi.candidateTextBytes)
    expect(mergeAdjacentText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, image])).toEqual([
      { type: 'text', text: 'ab' },
      image,
    ])
  })
})
