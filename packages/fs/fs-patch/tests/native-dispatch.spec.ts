/** Native dispatch checks use an observed addon so a missing binary cannot hide fallback regressions. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApplyHunksResult, PatchHunk } from '../src/types.ts'

type ApplyHunks = (before: string, hunks: readonly PatchHunk[]) => ApplyHunksResult

function restoreRuntime(): void {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
}

afterEach(restoreRuntime)

async function withNative(
  nativeApply: ApplyHunks,
  disabledAtLoad: string | undefined,
  run: (apply: ApplyHunks) => void,
): Promise<void> {
  const originalProcess = process
  vi.stubEnv('FAST_ANYTHING_DISABLE', disabledAtLoad)
  try {
    vi.stubGlobal('process', {
      ...originalProcess,
      getBuiltinModule: (id: string) => id === 'node:module'
        ? { createRequire: () => () => ({ applyHunks: nativeApply }) }
        : originalProcess.getBuiltinModule(id),
    })
    vi.resetModules()
    const { applyHunks } = await import('../src/apply.ts')
    run(applyHunks)
  } finally {
    restoreRuntime()
  }
}

describe('applyHunks native dispatch', () => {
  it('dispatches well-formed strings to an available native addon', async () => {
    const nativeApply = vi.fn<ApplyHunks>(() => ({ ok: true, after: 'native output\n' }))
    const hunks: PatchHunk[] = [{ lineNumber: 2, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }]
    await withNative(nativeApply, undefined, (apply) => {
      expect(apply('a\n', hunks)).toEqual({ ok: true, after: 'native output\n' })
      expect(nativeApply).toHaveBeenCalledExactlyOnceWith('a\n', hunks)
    })
  })

  it.each<{
    name: string
    before: string
    hunks: PatchHunk[]
    expected: ApplyHunksResult
  }>([
    {
      name: 'untouched source text',
      before: '\uD800\na\n',
      hunks: [{ lineNumber: 2, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }],
      expected: { ok: true, after: '\uD800\nb\n' },
    },
    {
      name: 'a context anchor',
      before: 'a\n',
      hunks: [{ lineNumber: 2, context: '\uDC00', oldLines: ['a'], newLines: ['b'], isEndOfFile: false }],
      expected: { ok: false, failure: { hunkLineNumber: 2, stage: 'context', searchStart: 0, pattern: ['\uDC00'] } },
    },
    {
      name: 'an old line',
      before: 'a\n',
      hunks: [{ lineNumber: 2, oldLines: ['\uD800'], newLines: ['b'], isEndOfFile: false }],
      expected: { ok: false, failure: { hunkLineNumber: 2, stage: 'oldLines', searchStart: 0, pattern: ['\uD800'] } },
    },
    {
      name: 'a new line',
      before: 'a\n',
      hunks: [{ lineNumber: 2, oldLines: ['a'], newLines: ['\uDC00'], isEndOfFile: false }],
      expected: { ok: true, after: '\uDC00\n' },
    },
  ])('preserves an unpaired surrogate in $name without calling native', async ({ before, hunks, expected }) => {
    const nativeApply = vi.fn<ApplyHunks>(() => {
      throw new Error('Unpaired surrogates must not reach the UTF-8 addon')
    })
    await withNative(nativeApply, undefined, (apply) => {
      expect(apply(before, hunks)).toEqual(expected)
      expect(nativeApply).not.toHaveBeenCalled()
    })
  })

  it.each([undefined, '1'])('honors runtime disabling and re-enabling after loading with %j', async (disabledAtLoad) => {
    const nativeApply = vi.fn<ApplyHunks>(() => ({ ok: true, after: 'native output\n' }))
    const hunks: PatchHunk[] = [{ lineNumber: 2, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }]
    await withNative(nativeApply, disabledAtLoad, (apply) => {
      vi.stubEnv('FAST_ANYTHING_DISABLE', '1')
      expect(apply('a\n', hunks)).toEqual({ ok: true, after: 'b\n' })
      expect(nativeApply).not.toHaveBeenCalled()
      vi.stubEnv('FAST_ANYTHING_DISABLE', undefined)
      expect(apply('a\n', hunks)).toEqual({ ok: true, after: 'native output\n' })
      expect(nativeApply).toHaveBeenCalledExactlyOnceWith('a\n', hunks)
      vi.stubEnv('FAST_ANYTHING_DISABLE', '1')
      expect(apply('a\n', hunks)).toEqual({ ok: true, after: 'b\n' })
      expect(nativeApply).toHaveBeenCalledTimes(1)
    })
  })
})
