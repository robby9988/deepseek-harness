/**
 * Private child process entry: load the native recognizer, listen on loopback, then print
 * `{"port":N}` (or `{"port":N,"probed":true}` after a passing CPU probe) and a newline as the
 * only stdout output. When the startup CPU probe fails, it prints `{"cpuUnsupported":true}\n`
 * and exits with code 0. The Host passes the configuration and model paths as JSON in `argv[2]`
 * and the bearer secret in `DSH_SPEECH_TOKEN`, which is removed from the environment once read.
 * A failure before readiness writes only its message to stderr and exits with code 1.
 */
import { z } from 'zod'
import { Config } from './config.ts'
import { CpuUnsupportedError } from './cpu-probe.ts'
import { createTranscriber, type InferenceConfig } from './inference.ts'
import { startRecognitionServer } from './process-server.ts'

const senseVoicePathsSchema = z.object({ model: z.string().min(1), tokens: z.string().min(1), vad: z.string().min(1) })
const qwen3PathsSchema = z.object({
  convFrontend: z.string().min(1),
  encoder: z.string().min(1),
  decoder: z.string().min(1),
  tokenizerDir: z.string().min(1),
  vad: z.string().min(1),
})
const funasrPathsSchema = z.object({
  encoderAdaptor: z.string().min(1),
  llm: z.string().min(1),
  embedding: z.string().min(1),
  tokenizerDir: z.string().min(1),
  vad: z.string().min(1),
  probeAudio: z.string().min(1).optional(),
  runCpuProbe: z.boolean().optional(),
})

function parseInferenceConfig(raw: unknown): InferenceConfig {
  const base = Config(z.record(z.string(), z.unknown()).parse(raw))
  switch (base.modelFamily) {
    case 'qwen3-asr': return Object.assign(base, qwen3PathsSchema.parse(raw))
    case 'funasr-nano': return Object.assign(base, funasrPathsSchema.parse(raw))
    case 'sensevoice': return Object.assign(base, senseVoicePathsSchema.parse(raw))
  }
}

async function main(): Promise<void> {
  const raw: unknown = JSON.parse(z.string().parse(process.argv[2]))
  const config = parseInferenceConfig(raw)
  const token = z.string().regex(/^[a-f0-9]{64}$/).parse(process.env.DSH_SPEECH_TOKEN)
  delete process.env.DSH_SPEECH_TOKEN
  let transcribe: ReturnType<typeof createTranscriber>
  try {
    transcribe = createTranscriber(config)
  } catch (error) {
    if (error instanceof CpuUnsupportedError) {
      await new Promise<void>((resolve) => {
        process.stdout.write(`${JSON.stringify({ cpuUnsupported: true })}\n`, () => { resolve() })
      })
      process.exit(0)
    }
    throw error
  }
  const { port } = await startRecognitionServer(token, config.maxAudioBytes, transcribe)
  const ready = config.runCpuProbe === true ? { port, probed: true } : { port }
  process.stdout.write(`${JSON.stringify(ready)}\n`)
}

main().catch((error: unknown) => {
  // Exit once the message is flushed: a loaded native recognizer would otherwise keep the process alive.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () => { process.exit(1) })
})
