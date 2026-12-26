/** CPU probe cache tracks host/runtime identity and rejects unusable transcripts. */
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  cpuProbeCachePath,
  currentCpuFingerprint,
  isProbeTranscriptUsable,
  readCpuProbeVerdict,
  writeCpuProbeVerdict,
} from '../src/cpu-probe.ts'

const osMock = vi.hoisted(() => ({ cpus: vi.fn(() => [{ model: '  Test CPU  ' }]) }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, cpus: osMock.cpus }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  osMock.cpus.mockReturnValue([{ model: '  Test CPU  ' }])
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-speech-probe-'))
  roots.push(root)
  return root
}

it('builds cache paths and fingerprints with an unknown CPU fallback', () => {
  expect(cpuProbeCachePath('/data')).toBe(join('/data', 'models', 'funasr-nano', 'cpu-probe-cache.json'))
  expect(currentCpuFingerprint('1.13.8')).toEqual({
    modelKey: 'funasr-nano-int8-2025-12-30',
    sherpaVersion: '1.13.8',
    cpuModel: 'Test CPU',
    platform: process.platform,
    arch: process.arch,
  })
  osMock.cpus.mockReturnValueOnce([])
  expect(currentCpuFingerprint('1.13.8').cpuModel).toBe('unknown')
})

it('accepts only probe transcripts with at least two non-punctuation characters', () => {
  expect(isProbeTranscriptUsable('')).toBe(false)
  expect(isProbeTranscriptUsable(' ,.!? ')).toBe(false)
  expect(isProbeTranscriptUsable('a!')).toBe(false)
  expect(isProbeTranscriptUsable('ab')).toBe(true)
  expect(isProbeTranscriptUsable('你好！')).toBe(true)
})

it('persists verdicts atomically and invalidates on corrupt data or fingerprint mismatch', async () => {
  const root = await fixture()
  const cachePath = cpuProbeCachePath(root)
  const fp = currentCpuFingerprint('1.13.8')
  expect(await readCpuProbeVerdict(cachePath, fp)).toBeUndefined()

  await writeCpuProbeVerdict(cachePath, fp, 'ok', 12)
  expect(await readCpuProbeVerdict(cachePath, fp)).toBe('ok')
  expect(JSON.parse(await readFile(cachePath, 'utf8'))).toMatchObject({ ...fp, status: 'ok', chars: 12 })

  await writeCpuProbeVerdict(cachePath, fp, 'unsupported', 0)
  expect(await readCpuProbeVerdict(cachePath, fp)).toBe('unsupported')

  for (const field of ['modelKey', 'sherpaVersion', 'cpuModel', 'platform', 'arch'] as const) {
    expect(await readCpuProbeVerdict(cachePath, { ...fp, [field]: 'changed' })).toBeUndefined()
  }

  await writeFile(cachePath, '{not json')
  expect(await readCpuProbeVerdict(cachePath, fp)).toBeUndefined()

  await writeFile(cachePath, JSON.stringify({ ...fp, status: 'maybe', chars: 1 }))
  expect(await readCpuProbeVerdict(cachePath, fp)).toBeUndefined()
})

it('rethrows non-ENOENT read errors and removes temp files when rename fails', async () => {
  const root = await fixture()
  const cachePath = cpuProbeCachePath(root)
  const fp = currentCpuFingerprint('1.13.8')
  await expect(readCpuProbeVerdict(root, fp)).rejects.toThrow()

  vi.mocked(rename).mockRejectedValueOnce(new Error('rename failed'))
  await expect(writeCpuProbeVerdict(cachePath, fp, 'ok', 5)).rejects.toThrow('rename failed')
  expect(await readdir(join(root, 'models', 'funasr-nano'))).toEqual([])
})
