/** Cached startup audio-probe verdict for INT8 models sensitive to CPU instruction support. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** Identity keys that invalidate the cached CPU probe verdict when changed. */
export interface CpuProbeFingerprint {
  readonly modelKey: string
  readonly sherpaVersion: string
  readonly cpuModel: string
  readonly platform: string
  readonly arch: string
}

/** Persisted result of running the startup audio probe on the current host CPU. */
export type CpuProbeVerdict = 'ok' | 'unsupported'

const probeCacheSchema = z.object({
  modelKey: z.string(),
  sherpaVersion: z.string(),
  cpuModel: z.string(),
  platform: z.string(),
  arch: z.string(),
  status: z.enum(['ok', 'unsupported']),
  chars: z.number().nonnegative(),
})

/** Raised when the host CPU produces empty or unusable output from the startup audio probe. */
export class CpuUnsupportedError extends Error {}

/**
 * Resolve the persistent CPU probe cache file under the provider data root.
 * @param dataRoot - absolute directory owning local speech caches.
 * @returns path to `cpu-probe-cache.json` for Fun-ASR-Nano.
 */
export function cpuProbeCachePath(dataRoot: string): string {
  return join(dataRoot, 'models', 'funasr-nano', 'cpu-probe-cache.json')
}

/**
 * Capture the current host CPU and runtime fingerprint for cache validation.
 * @param sherpaVersion - installed `sherpa-onnx-node` package version.
 * @returns fingerprint matching the pinned Fun-ASR-Nano INT8 release.
 */
export function currentCpuFingerprint(sherpaVersion: string): CpuProbeFingerprint {
  const cpuModel = cpus()[0]?.model.trim() || 'unknown'
  return {
    modelKey: 'funasr-nano-int8-2025-12-30',
    sherpaVersion,
    cpuModel,
    platform: process.platform,
    arch: process.arch,
  }
}

/**
 * Determine whether a startup probe transcript contains at least two non-punctuation characters.
 * @param text - decoded text returned by the recognizer for the probe audio.
 * @returns true when the CPU produced usable speech output.
 */
export function isProbeTranscriptUsable(text: string): boolean {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '').length >= 2
}

/**
 * Load a cached CPU probe verdict if the file exists, parses cleanly, and matches the fingerprint.
 * @param cachePath - path returned by {@link cpuProbeCachePath}.
 * @param fingerprint - current host and runtime fingerprint.
 * @returns `'ok'`, `'unsupported'`, or `undefined` when missing, invalid, or stale.
 */
export async function readCpuProbeVerdict(cachePath: string,
  fingerprint: CpuProbeFingerprint): Promise<CpuProbeVerdict | undefined> {
  let raw: string
  try {
    raw = await readFile(cachePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_invalidJson) {
    return undefined
  }
  const result = probeCacheSchema.safeParse(parsed)
  if (!result.success) return undefined
  const entry = result.data
  if (entry.modelKey !== fingerprint.modelKey
    || entry.sherpaVersion !== fingerprint.sherpaVersion
    || entry.cpuModel !== fingerprint.cpuModel
    || entry.platform !== fingerprint.platform
    || entry.arch !== fingerprint.arch) {
    return undefined
  }
  return entry.status
}

/**
 * Atomically persist the CPU probe verdict under its parent directory.
 * @param cachePath - destination cache file path.
 * @param fingerprint - host and runtime fingerprint recorded with the verdict.
 * @param status - probe outcome to cache.
 * @param chars - count of non-punctuation characters decoded from the probe audio.
 */
export async function writeCpuProbeVerdict(cachePath: string, fingerprint: CpuProbeFingerprint,
  status: CpuProbeVerdict, chars: number): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true })
  const temp = `${cachePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify({ ...fingerprint, status, chars })}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, cachePath)
  } finally {
    await rm(temp, { force: true })
  }
}
