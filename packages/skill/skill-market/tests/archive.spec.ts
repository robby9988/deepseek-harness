import { expect, it } from 'vitest'
import { isSafeRelativePath, readArchive } from '../src/archive.ts'
import { ALPHA, tarball, type TarEntry } from './support.ts'

const URL = 'https://source.example/archive.tar.gz'
const LIMITS = { maxFiles: 8, maxBytes: 4096 }

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(() => {
    throw new Error('expected a failure')
  }, (error: unknown) => error)
}

it('reads the regular files under the one top-level directory', async () => {
  const bytes = tarball([
    { path: 'repo-abc/', type: '5' },
    { path: 'repo-abc/SKILL.md', content: ALPHA },
    { path: 'repo-abc/reference/notes.md', content: 'notes' },
    { path: 'repo-abc/link', type: '2', linkpath: 'SKILL.md' },
  ])
  const files = await readArchive(URL, bytes, LIMITS)
  expect([...files.keys()]).toEqual(['SKILL.md', 'reference/notes.md'])
  expect(new TextDecoder().decode(files.get('SKILL.md'))).toBe(ALPHA)
})

it('reads entries a leading ./ prefixes', async () => {
  const bytes = tarball([{ path: './', type: '5' }, { path: './repo-abc/SKILL.md', content: ALPHA }])
  const files = await readArchive(URL, bytes, LIMITS)
  expect([...files.keys()]).toEqual(['SKILL.md'])
})

it.each([
  ['an entry above the root', [{ path: '../evil.md', content: 'x' }], 'unsafe entry path'],
  ['an absolute entry', [{ path: '/etc/passwd', content: 'x' }], 'unsafe entry path'],
  ['an entry with a device name', [{ path: 'repo-abc/con/x.md', content: 'x' }], 'unsafe entry path'],
  ['an entry with a drive segment', [{ path: 'C:/x.md', content: 'x' }], 'unsafe entry path'],
  ['an entry with a dot segment', [{ path: 'repo-abc/./x.md', content: 'x' }], 'unsafe entry path'],
  ['entries under two roots', [{ path: 'a/SKILL.md' }, { path: 'b/SKILL.md' }, { path: 'c/SKILL.md' }], 'more than one top-level directory'],
  ['the same path twice', [{ path: 'a/SKILL.md' }, { path: 'a/SKILL.md' }], 'appears twice'],
])('rejects %s', async (_case, entries, message) => {
  const error = await failure(readArchive(URL, tarball(entries as readonly TarEntry[]), LIMITS))
  expect(error).toMatchObject({ code: 'skill-market/invalid-archive', details: { url: URL } })
  expect(String(error)).toContain(message)
})

it('rejects more files than the limit allows', async () => {
  const entries = Array.from({ length: 3 }, (_unused, index) => ({ path: `root/f${String(index)}.md`, content: 'x' }))
  const error = await failure(readArchive(URL, tarball(entries), { maxFiles: 2, maxBytes: 4096 }))
  expect(String(error)).toContain('more than 2 files')
})

it('rejects files beyond the byte limit', async () => {
  const bytes = tarball([{ path: 'root/big.md', content: 'x'.repeat(64) }])
  const error = await failure(readArchive(URL, bytes, { maxFiles: 8, maxBytes: 32 }))
  expect(String(error)).toContain('files exceed 32 bytes')
})

it('aborts a gzip decompression bomb before inflating past the byte limit', async () => {
  const { gzipSync } = await import('node:zlib')
  const bomb = new Uint8Array(gzipSync(Buffer.alloc(64 * 1024)))
  const error = await failure(readArchive(URL, bomb, { maxFiles: 8, maxBytes: 1024 }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-archive', details: { url: URL } })
  expect(String(error)).toContain('files exceed 1024 bytes')
})

it('rejects a tar whose declared size lies below its decompressed stream bytes', async () => {
  const content = 'x'.repeat(2048)
  const bytes = tarball([{ path: 'root/big.md', content, size: 1 }])
  const error = await failure(readArchive(URL, bytes, { maxFiles: 8, maxBytes: 1024 }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-archive', details: { url: URL } })
  expect(String(error)).toContain('files exceed 1024 bytes')
})

it('rejects a stream that is not a gzip tarball', async () => {
  const error = await failure(readArchive(URL, new Uint8Array([1, 2, 3]), LIMITS))
  expect(error).toMatchObject({ code: 'skill-market/invalid-archive', details: { url: URL } })
  expect(String(error)).toContain('the archive could not be read')
})

it.each([
  ['skills/alpha', true],
  ['alpha', true],
  ['', false],
  ['/absolute', false],
  ['../escape', false],
  ['skills/../escape', false],
  ['./alpha', false],
  ['skills\\alpha', false],
  ['skills\u0000alpha', false],
  ['C:/alpha', false],
  ['con/alpha', false],
])('treats %s as a safe relative path: %s', (path, safe) => {
  expect(isSafeRelativePath(path)).toBe(safe)
})
