/** CPU local ASR inference and Silero segmentation, confined to the recognition process. */
import { createRequire } from 'node:module'
import type { Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { Config } from './config.ts'
import { CpuUnsupportedError, isProbeTranscriptUsable } from './cpu-probe.ts'
import { applyHotwordCasing, languagesForModel, mapLanguageHint, normalizeHotwords, validateInput } from './input.ts'

/** Per-request transcription modifiers forwarded from the Host process. */
export interface TranscribeOptions {
  readonly hotwords?: readonly string[]
  readonly preview?: boolean
}

/** Verified files and validated inference settings sent by the Host. */
export interface InferenceConfig extends Config {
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
  readonly runCpuProbe?: boolean | undefined
}

interface Stream {
  acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void
  setOption?(key: string, value: string): void
}
interface Recognizer {
  createStream(): Stream
  setConfig(config: object): void
  decode(stream: Stream): void
  getResult(stream: Stream): { text: string }
}
interface Detector {
  acceptWaveform(samples: Float32Array): void
  isEmpty(): boolean
  front(externalBuffer: false): { start: number; samples: Float32Array }
  pop(): void
  reset(): void
  flush(): void
}
interface Sherpa {
  OfflineRecognizer: new (config: object) => Recognizer
  Vad: new (config: object, bufferSeconds: number) => Detector
  readWave: (filename: string) => { samples: Float32Array; sampleRate: number }
}

/**
 * Load one native recognizer and Silero VAD pair for the configured model family.
 * @param config - verified ONNX paths and explicit CPU/VAD limits.
 * @returns synchronous inference confined to its dedicated process.
 */
export function createTranscriber(
  config: InferenceConfig,
): (audio: Uint8Array, language: string, options?: TranscribeOptions) => Transcript {
  // sherpa-onnx-node publishes a CommonJS Node-API binding with JSDoc but no declarations.
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as Sherpa
  const supportedLanguages = languagesForModel(config.modelFamily)
  const maxSpeech = config.modelFamily === 'funasr-nano' ? Math.min(config.segmentSeconds, 20) : config.segmentSeconds
  const detector = new sherpa.Vad({
    sileroVad: {
      model: config.vad,
      threshold: config.vadThreshold,
      minSilenceDuration: config.minSilenceSeconds,
      minSpeechDuration: config.minSpeechSeconds,
      maxSpeechDuration: maxSpeech,
      windowSize: 512,
    },
    sampleRate: 16000, numThreads: config.threads, provider: 'cpu', debug: 0,
  }, maxSpeech + config.minSilenceSeconds + 1)

  const onsetPadding = Math.round(config.vadOnsetPaddingSeconds * 16000)

  const decodeSegments = (
    recognizer: Recognizer,
    audio: Uint8Array,
    hotwords: readonly string[],
    beforeDecode?: (stream: Stream) => void,
  ): { text: string; inferenceSeconds: number } => {
    const pcm = new DataView(audio.buffer, audio.byteOffset + 44, audio.byteLength - 44)
    const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
    detector.reset()
    const started = performance.now()
    const texts: string[] = []
    // Silero cannot back-date the first segment of a cold detector, so it reports a start index
    // several frames after speech actually began; restore that dropped onset from the recording.
    let isFirstSegment = true
    const drain = (): void => {
      while (!detector.isEmpty()) {
        // Electron's V8 memory cage requires copied native buffers, including VAD output.
        const segment = detector.front(false)
        let speech = segment.samples
        if (isFirstSegment) {
          isFirstSegment = false
          const from = Math.max(0, segment.start - onsetPadding)
          if (from < segment.start) {
            const restored = new Float32Array(segment.start - from + speech.length)
            restored.set(samples.subarray(from, segment.start))
            restored.set(speech, segment.start - from)
            speech = restored
          }
        }
        const stream = recognizer.createStream()
        beforeDecode?.(stream)
        stream.acceptWaveform({ sampleRate: 16000, samples: speech })
        recognizer.decode(stream)
        texts.push(recognizer.getResult(stream).text.trim())
        detector.pop()
      }
    }
    for (let offset = 0; offset < samples.length; offset += 512) {
      detector.acceptWaveform(samples.subarray(offset, offset + 512))
      drain()
    }
    detector.flush()
    drain()
    const rawText = texts.filter(Boolean).join(' ').trim()
    return { text: applyHotwordCasing(rawText, hotwords), inferenceSeconds: (performance.now() - started) / 1000 }
  }

  if (config.modelFamily === 'qwen3-asr') {
    const recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        qwen3Asr: {
          convFrontend: config.convFrontend,
          encoder: config.encoder,
          decoder: config.decoder,
          tokenizer: config.tokenizerDir,
          maxTotalLen: 512,
          maxNewTokens: 256,
          hotwords: '',
        },
        tokens: '', numThreads: config.threads, provider: 'cpu', debug: 0,
      },
    })
    return (audio, language, options) => {
      const audioSeconds = validateInput(audio, language, config.maxAudioBytes, supportedLanguages)
      const mappedLang = mapLanguageHint('qwen3-asr', language)
      const hotwords = normalizeHotwords(options?.hotwords, config.maxHotwords)
      const result = decodeSegments(recognizer, audio, hotwords, (stream) => {
        if (hotwords.length > 0) stream.setOption?.('hotwords', hotwords.join(','))
        if (mappedLang) stream.setOption?.('language', mappedLang)
      })
      return { text: result.text, audioSeconds, inferenceSeconds: result.inferenceSeconds }
    }
  }

  if (config.modelFamily === 'funasr-nano') {
    const buildFunAsr = (language: string, hotwords: readonly string[]): Recognizer => new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        funasrNano: {
          encoderAdaptor: config.encoderAdaptor,
          llm: config.llm,
          embedding: config.embedding,
          tokenizer: config.tokenizerDir,
          language,
          itn: 1,
          hotwords: hotwords.join(','),
        },
        tokens: '', numThreads: config.threads, provider: 'cpu', debug: 0,
      },
    })
    let activeLanguage = ''
    let activeHotwordsList: string[] = []
    let activeHotwords = new Set<string>()
    let recognizer = buildFunAsr(activeLanguage, activeHotwordsList)
    if (config.runCpuProbe === true && config.probeAudio) {
      const wave = sherpa.readWave(config.probeAudio)
      const stream = recognizer.createStream()
      stream.acceptWaveform({ sampleRate: wave.sampleRate, samples: wave.samples })
      recognizer.decode(stream)
      if (!isProbeTranscriptUsable(recognizer.getResult(stream).text)) {
        throw new CpuUnsupportedError('Fun-ASR-Nano INT8 produced empty output on this CPU')
      }
    }
    return (audio, language, options) => {
      const audioSeconds = validateInput(audio, language, config.maxAudioBytes, supportedLanguages)
      const mappedLang = mapLanguageHint('funasr-nano', language)
      const hotwords = normalizeHotwords(options?.hotwords, config.maxHotwords)
      if (options?.preview !== true) {
        const languageChanged = mappedLang !== activeLanguage
        const hasNewHotword = hotwords.some(word => !activeHotwords.has(word.toLowerCase()))
        if (languageChanged || hasNewHotword) {
          activeLanguage = mappedLang
          if (hasNewHotword) {
            activeHotwordsList = hotwords
            activeHotwords = new Set(hotwords.map(word => word.toLowerCase()))
          }
          recognizer = buildFunAsr(activeLanguage, activeHotwordsList)
        }
      }
      const result = decodeSegments(recognizer, audio, hotwords)
      return { text: result.text, audioSeconds, inferenceSeconds: result.inferenceSeconds }
    }
  }

  const nativeConfig = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: config.model, language: 'auto', useInverseTextNormalization: 1 },
      tokens: config.tokens, numThreads: config.threads, provider: 'cpu', debug: 0,
    },
  }
  const recognizer = new sherpa.OfflineRecognizer(nativeConfig)
  return (audio, language, options) => {
    const audioSeconds = validateInput(audio, language, config.maxAudioBytes, supportedLanguages)
    const hotwords = normalizeHotwords(options?.hotwords, config.maxHotwords)
    nativeConfig.modelConfig.senseVoice.language = language
    recognizer.setConfig(nativeConfig)
    const result = decodeSegments(recognizer, audio, hotwords)
    return { text: result.text, audioSeconds, inferenceSeconds: result.inferenceSeconds }
  }
}
