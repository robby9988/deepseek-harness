/** Optional local ASR provider supporting SenseVoice, Qwen3-ASR, and Fun-ASR-Nano; activation performs no downloads or model loading. */
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-speech-to-text'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { SpeechProviderId } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { Config } from './config.ts'
import { SenseVoiceWorker } from './recognizer.ts'
import { languagesForModel } from './input.ts'

export { Config } from './config.ts'
export type { LocalSpeechModelFamily } from './config.ts'
export const name = 'experimental-speech-to-text-sensevoice'
export const inject = ['speechToText', 'subprocess']

/**
 * Register the local recognizer and inspect disk caches without downloading or loading models.
 * @param ctx - Host registry and subprocess owner.
 * @param config - validated runtime configuration.
 */
export function apply(ctx: Context, config: Config): void {
  for (const path of [config.dataRoot, config.modelDirectory, config.vadModelPath]) {
    if (path !== undefined && !isAbsolute(path)) throw new Error(`SenseVoice paths must be absolute: ${path}`)
  }
  for (const origin of config.modelOrigin === undefined ? config.modelOrigins : [config.modelOrigin]) new URL(origin)
  const worker = new SenseVoiceWorker(ctx, config)
  const displayName = config.modelFamily === 'qwen3-asr' ? 'Qwen3-ASR 0.6B (INT8)'
    : config.modelFamily === 'funasr-nano' ? 'Fun-ASR-Nano (INT8)'
      : `SenseVoiceSmall (${config.precision.toUpperCase()})`
  const estimatedBytes = config.modelFamily === 'qwen3-asr' ? 1_200_000_000
    : config.modelFamily === 'funasr-nano' ? 1_500_000_000
      : config.precision === 'int8' ? 1_000_000_000 : 2_000_000_000
  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info: {
        id: config.providerId as SpeechProviderId,
        name: displayName,
        location: 'host-local',
        languages: languagesForModel(config.modelFamily),
        downloadSources: worker.downloadSources,
        setupEstimate: {
          recommendedDiskBytes: estimatedBytes,
          expectedMemoryBytes: estimatedBytes,
          minimumMinutes: 1,
          maximumMinutes: 10,
        },
      },
      preparation: worker,
      transcribe: async (input, signal) => await worker.transcribe(input, signal),
    })
    worker.inspect()
    return async () => {
      const removing = unregister()
      await worker.dispose()
      await removing
    }
  })
}
