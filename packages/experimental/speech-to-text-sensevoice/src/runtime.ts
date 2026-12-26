/** Verified runtime assets and managed command execution for local transcription. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { access, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { Config } from './config.ts'
import type { SpeechPreparationState } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { timeoutOf } from '@deepseek-ai/dsh-timeout'
import { classifyDownloadFailure, SpeechDownloadError } from './download-error.ts'
import { orderModelSources } from './model-sources.ts'

/** Release-pinned downloadable file. */
export interface Asset {
  readonly name: string
  readonly url: string
  readonly sha256: string
  readonly bytes: number
}

interface Qwen3AsrLock {
  convFrontend: Asset
  encoder: Asset
  decoder: Asset
  tokenizer: Asset[]
}

interface FunasrNanoLock {
  encoderAdaptor: Asset
  llm: Asset
  embedding: Asset
  tokenizer: Asset[]
  probeAudio: Asset
}

interface RuntimeLock {
  models: Record<Config['precision'], Asset>
  tokens: Asset
  vad: Asset
  qwen3Asr: Qwen3AsrLock
  funasrNano: FunasrNanoLock
}

/** Prepared model and process paths, private to the local provider. */
export interface RuntimePaths {
  readonly model?: string | undefined
  readonly tokens?: string | undefined
  readonly convFrontend?: string | undefined
  readonly encoder?: string | undefined
  readonly decoder?: string | undefined
  readonly encoderAdaptor?: string | undefined
  readonly llm?: string | undefined
  readonly embedding?: string | undefined
  readonly tokenizerDir?: string | undefined
  readonly probeAudio?: string | undefined
  readonly vad: string
  readonly worker: string
}

interface ManagedAsset {
  readonly asset: Asset
  readonly root: string
  readonly path: string
  readonly step: 'model' | 'vad'
}

interface ResolvedRuntime {
  readonly paths: RuntimePaths
  readonly modelAssets: readonly ManagedAsset[]
  readonly requiredPaths: readonly string[]
  readonly vadAsset: ManagedAsset
  readonly optionalProbePath?: string
}

async function matchesAsset(path: string, asset: Asset, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  try {
    const info = await stat(path)
    if (!info.isFile()) throw new Error(`Speech asset is not a regular file: ${path}`)
    if (info.size !== asset.bytes) return false
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk as Buffer)
    return digest.digest('hex') === asset.sha256
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

function resolveRuntime(config: Config): ResolvedRuntime {
  const supported = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']
  if (!supported.includes(`${process.platform}-${process.arch}`)) throw new Error(`Local speech is unavailable for ${process.platform}-${process.arch}`)
  const lock = JSON.parse(readFileSync(new URL('../runtime/assets.json', import.meta.url), 'utf8')) as RuntimeLock
  const vadRoot = join(config.dataRoot, 'models', 'silero')
  const vad = config.vadModelPath ?? join(vadRoot, lock.vad.name)
  /* v8 ignore next -- built worker resolution is exercised by real Node and Electron process smokes */
  const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url))
  const vadAsset: ManagedAsset = { asset: lock.vad, root: vadRoot, path: vad, step: 'vad' }

  if (config.modelFamily === 'qwen3-asr') {
    const modelRoot = config.modelDirectory ?? join(config.dataRoot, 'models', 'qwen3-asr-0.6b-int8')
    const tokenizerDir = join(modelRoot, 'tokenizer')
    const convFrontend = join(modelRoot, lock.qwen3Asr.convFrontend.name)
    const encoder = join(modelRoot, lock.qwen3Asr.encoder.name)
    const decoder = join(modelRoot, lock.qwen3Asr.decoder.name)
    const modelAssets: ManagedAsset[] = [
      { asset: lock.qwen3Asr.convFrontend, root: modelRoot, path: convFrontend, step: 'model' },
      { asset: lock.qwen3Asr.encoder, root: modelRoot, path: encoder, step: 'model' },
      { asset: lock.qwen3Asr.decoder, root: modelRoot, path: decoder, step: 'model' },
      ...lock.qwen3Asr.tokenizer.map(asset => ({ asset, root: tokenizerDir, path: join(tokenizerDir, asset.name), step: 'model' as const })),
    ]
    return {
      paths: { convFrontend, encoder, decoder, tokenizerDir, vad, worker },
      modelAssets,
      requiredPaths: [...modelAssets.map(entry => entry.path), vad],
      vadAsset,
    }
  }

  if (config.modelFamily === 'funasr-nano') {
    const modelRoot = config.modelDirectory ?? join(config.dataRoot, 'models', 'funasr-nano-int8')
    const tokenizerDir = join(modelRoot, 'Qwen3-0.6B')
    const encoderAdaptor = join(modelRoot, lock.funasrNano.encoderAdaptor.name)
    const llm = join(modelRoot, lock.funasrNano.llm.name)
    const embedding = join(modelRoot, lock.funasrNano.embedding.name)
    const probeAudio = join(modelRoot, lock.funasrNano.probeAudio.name)
    const modelAssets: ManagedAsset[] = [
      { asset: lock.funasrNano.encoderAdaptor, root: modelRoot, path: encoderAdaptor, step: 'model' },
      { asset: lock.funasrNano.llm, root: modelRoot, path: llm, step: 'model' },
      { asset: lock.funasrNano.embedding, root: modelRoot, path: embedding, step: 'model' },
      ...lock.funasrNano.tokenizer.map(asset => ({ asset, root: tokenizerDir, path: join(tokenizerDir, asset.name), step: 'model' as const })),
      ...config.modelDirectory === undefined ? [{ asset: lock.funasrNano.probeAudio, root: modelRoot, path: probeAudio, step: 'model' as const }] : [],
    ]
    const paths: RuntimePaths = config.modelDirectory === undefined
      ? { encoderAdaptor, llm, embedding, tokenizerDir, probeAudio, vad, worker }
      : { encoderAdaptor, llm, embedding, tokenizerDir, vad, worker }
    return {
      paths,
      modelAssets,
      requiredPaths: [...modelAssets.map(entry => entry.path), vad],
      vadAsset,
      ...config.modelDirectory !== undefined ? { optionalProbePath: probeAudio } : {},
    }
  }

  const modelRoot = config.modelDirectory ?? join(config.dataRoot, 'models', 'sensevoice-onnx')
  const model = join(modelRoot, lock.models[config.precision].name)
  const tokens = join(modelRoot, lock.tokens.name)
  const modelAssets: ManagedAsset[] = [
    { asset: lock.models[config.precision], root: modelRoot, path: model, step: 'model' },
    { asset: lock.tokens, root: modelRoot, path: tokens, step: 'model' },
  ]
  return {
    paths: { model, tokens, vad, worker },
    modelAssets,
    requiredPaths: [model, tokens, vad],
    vadAsset,
  }
}

async function resolveOptionalProbe(resolved: ResolvedRuntime): Promise<RuntimePaths> {
  if (resolved.optionalProbePath === undefined) return resolved.paths
  try {
    await access(resolved.optionalProbePath)
    return { ...resolved.paths, probeAudio: resolved.optionalProbePath }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return resolved.paths
  }
}

async function verifyRuntime(config: Config, resolved: ResolvedRuntime, signal: AbortSignal): Promise<RuntimePaths | undefined> {
  signal.throwIfAborted()
  try { await Promise.all(resolved.requiredPaths.map(path => access(path))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
  const verified = [
    ...config.modelDirectory === undefined ? resolved.modelAssets : [],
    ...config.vadModelPath === undefined ? [resolved.vadAsset] : [],
  ]
  for (const entry of verified) if (!await matchesAsset(entry.path, entry.asset, signal)) return undefined
  signal.throwIfAborted()
  return await resolveOptionalProbe(resolved)
}

/**
 * Inspect existing models without downloading, writing files or starting the worker.
 * @param config - model paths and selected precision.
 * @param signal - provider cancellation or inspection deadline.
 * @returns cached paths when all files exist and managed assets match their pinned size and hash; otherwise undefined.
 */
export async function inspectRuntime(config: Config, signal: AbortSignal): Promise<RuntimePaths | undefined> {
  const resolved = resolveRuntime(config)
  return await verifyRuntime(config, resolved, signal)
}

/**
 * Download into a unique partial file, verify, then publish it atomically.
 * @param asset - pinned release identity.
 * @param root - provider-owned cache directory.
 * @param signal - preparation cancellation.
 * @param report - Host-owned progress publisher.
 * @returns verified local file path; failures carry localized-UI diagnostics through SpeechDownloadError.
 */
export async function downloadAsset(asset: Asset, root: string, signal: AbortSignal,
  report: (state: SpeechPreparationState) => void = () => {}): Promise<string> {
  signal.throwIfAborted()
  const destination = join(root, asset.name)
  const partial = `${destination}.${randomUUID()}.part`
  let source = new URL(asset.url).origin
  try {
    await mkdir(root, { recursive: true })
    if (await matchesAsset(destination, asset, signal)) return destination
    try {
      const response = await fetch(asset.url, { signal })
      source = new URL(response.url || asset.url).origin
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new SpeechDownloadError({ resource: asset.name, source, reason: 'http', status: response.status })
      }
      const digest = createHash('sha256')
      let completedBytes = 0
      const publish = (): void => { report({ phase: 'downloading', resource: asset.name, completedBytes, totalBytes: asset.bytes }) }
      publish()
      const hashing = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        completedBytes += chunk.length
        if (completedBytes > asset.bytes) {
          callback(new SpeechDownloadError({ resource: asset.name, source, reason: 'integrity' })); return
        }
        digest.update(chunk); publish(); callback(null, chunk)
      } })
      await pipeline(response.body, hashing, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal })
      if (completedBytes !== asset.bytes || digest.digest('hex') !== asset.sha256) {
        throw new SpeechDownloadError({ resource: asset.name, source, reason: 'integrity' })
      }
      signal.throwIfAborted()
      await rename(partial, destination)
      return destination
    } finally {
      await rm(partial, { force: true })
    }
  } catch (error) {
    const timedOut = timeoutOf(signal)
    if (signal.aborted && !timedOut || error instanceof SpeechDownloadError) throw error
    throw new SpeechDownloadError({ resource: asset.name, source,
      ...timedOut ? { reason: 'timeout' } : classifyDownloadFailure(error),
    }, { cause: error })
  }
}

/**
 * Resolve the bundled native runtime and prepare verified ONNX models on demand.
 * @param _ctx - Host context owning the preparation task.
 * @param config - model paths, precision, and download source policy.
 * @param signal - preparation cancellation or deadline.
 * @param report - Host-owned progress publisher.
 * @returns verified model and worker paths.
 */
export async function prepareRuntime(_ctx: Context, config: Config, signal: AbortSignal,
  report: (state: SpeechPreparationState) => void = () => {}): Promise<RuntimePaths> {
  const resolved = resolveRuntime(config)
  const download = async (asset: Asset, root: string, step: 'model' | 'vad'): Promise<void> => {
    if (await matchesAsset(join(root, asset.name), asset, signal)) return
    const origins = config.modelOrigin === undefined ? config.modelOrigins : [config.modelOrigin]
    const urls = await orderModelSources(asset.url, origins, config.modelProbeTimeoutMs, signal)
    for (const [index, url] of urls.entries()) {
      try {
        await downloadAsset({ ...asset, url }, root, signal, (state) => { report({ ...state, step }) })
        return
      } catch (error) {
        if (signal.aborted || !(error instanceof SpeechDownloadError) || error.download.reason === 'storage'
          || error.download.reason === 'unknown' || index === urls.length - 1) throw error
      }
    }
  }
  if (config.modelDirectory === undefined) {
    report({ phase: 'checking', step: 'model', startedAt: Date.now() })
    for (const entry of resolved.modelAssets) await download(entry.asset, entry.root, 'model')
  }
  if (config.vadModelPath === undefined) {
    report({ phase: 'checking', step: 'vad', startedAt: Date.now() })
    await download(resolved.vadAsset.asset, resolved.vadAsset.root, 'vad')
  }
  report({ phase: 'checking', step: 'verify', startedAt: Date.now() })
  const verified = await verifyRuntime(config, resolved, signal)
  if (!verified) throw new Error('Speech model verification failed: missing or corrupted model files')
  return verified
}
