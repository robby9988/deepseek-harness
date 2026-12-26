/** Hotword sanitization, workspace extraction caching, and priority merging. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  extractWorkspaceHotwords,
  MAX_HOTWORD_LENGTH,
  MAX_HOTWORDS,
  mergeHotwords,
  sanitizeHotwords,
} from '../src/hotwords.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

it('sanitizes noise, punctuation, length, case-insensitive duplicates, and caps results', () => {
  expect(sanitizeHotwords(undefined)).toEqual([])
  expect(sanitizeHotwords(['DeepSeek'], 0)).toEqual([])
  const longTerm = 'a'.repeat(MAX_HOTWORD_LENGTH + 12)
  expect(sanitizeHotwords([
    '  DeepSeek,  Cordis; \n[ONNX]<ASR>\u0007  ',
    'deepseek cordis onnx asr',
    'a',
    '测',
    '   ',
    ',;;<>[]',
    'TypeScript',
    'typescript',
    longTerm,
  ])).toEqual([
    'DeepSeek Cordis ONNX ASR',
    '测',
    'TypeScript',
    'a'.repeat(MAX_HOTWORD_LENGTH),
  ])
  const many = Array.from({ length: 40 }, (_, index) => `term-${index}`)
  expect(sanitizeHotwords(many)).toHaveLength(MAX_HOTWORDS)
  expect(sanitizeHotwords(many, 3)).toEqual(['term-0', 'term-1', 'term-2'])
})

it('extracts bounded workspace terms with TTL caching and ignores unreadable manifests', async () => {
  const root = await makeTempWorkspace('dsh-hotwords-')
  await mkdir(path.join(root, 'packages', 'alpha'), { recursive: true })
  await writeFile(path.join(root, 'packages', 'ignored-file.ts'), '')
  for (let i = 0; i < 20; i++) {
    await mkdir(path.join(root, 'packages', `pkg-${String(i).padStart(2, '0')}`), { recursive: true })
  }
  await mkdir(path.join(root, 'src', 'voice'), { recursive: true })
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/demo-app',
    dependencies: { '@deepseek-ai/cordis': 'workspace:*', '@types/node': '^24.0.0', zod: '4.0.0' },
    peerDependencies: { react: '^19.0.0' },
    devDependencies: { vitest: '^4.0.0', '@types/react': '^19.0.0' },
    optionalDependencies: null,
  }))

  let clock = 1000
  const first = await extractWorkspaceHotwords([root], { ttlMs: 1000, now: () => clock })
  expect(first).toContain(path.basename(root))
  expect(first).toContain('demo-app')
  expect(first).toContain('cordis')
  expect(first).toContain('zod')
  expect(first).toContain('react')
  expect(first).toContain('vitest')
  expect(first).toContain('alpha')
  expect(first).not.toContain('node')
  expect(first).not.toContain('ignored-file.ts')
  expect(first.length).toBeLessThanOrEqual(MAX_HOTWORDS)

  // Mutate package.json while still inside TTL -> cached entry is returned.
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'updated-name' }))
  clock = 1500
  expect(await extractWorkspaceHotwords([root], { ttlMs: 1000, now: () => clock })).toContain('demo-app')

  // Advance past TTL -> refreshed entry is returned.
  clock = 2500
  const refreshed = await extractWorkspaceHotwords([root], { ttlMs: 1000, now: () => clock })
  expect(refreshed).toContain('updated-name')
  expect(refreshed).not.toContain('demo-app')

  // Default options path with a non-object manifest and a missing workspace directory.
  const odd = await makeTempWorkspace('dsh-hotwords-odd-')
  await writeFile(path.join(odd, 'package.json'), '"not-an-object"')
  expect(await extractWorkspaceHotwords([odd])).toContain(path.basename(odd))

  const emptyManifest = await makeTempWorkspace('dsh-hotwords-empty-')
  await writeFile(path.join(emptyManifest, 'package.json'), JSON.stringify({ name: 42, dependencies: 'bad' }))
  expect(await extractWorkspaceHotwords([emptyManifest])).toContain(path.basename(emptyManifest))

  const missing = path.join(root, 'does-not-exist')
  expect(await extractWorkspaceHotwords([missing])).toContain('does-not-exist')
})

it('handles empty scoped names in manifests safely', async () => {
  const root = await makeTempWorkspace('dsh-hotwords-scope-')
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@scope/',
    dependencies: { '@scope/': '1.0.0', '@types/fs': '1.0.0' },
  }))
  const terms = await extractWorkspaceHotwords([root], { ttlMs: 0 })
  expect(terms).toEqual([path.basename(root)])
})

it('merges explicit hotwords ahead of workspace terms within the cap', () => {
  const workspace = Array.from({ length: 24 }, (_, index) => `ws-${index}`)
  expect(mergeHotwords(undefined, ['ws-0', 'ws-1'])).toEqual(['ws-0', 'ws-1'])
  const merged = mergeHotwords(['CustomOne', 'ws-0'], workspace)
  expect(merged[0]).toBe('CustomOne')
  expect(merged[1]).toBe('ws-0')
  expect(merged).toHaveLength(MAX_HOTWORDS)
})

it('evicts the oldest workspace cache entry once the cache reaches its bound', async () => {
  const paths = Array.from({ length: 66 }, (_, index) => `/virtual/cache-evict-${String(index)}`)
  const terms = await extractWorkspaceHotwords(paths, { ttlMs: 60_000, now: () => 5000 })
  expect(terms).toHaveLength(MAX_HOTWORDS)
})
