/** Browser-owned microphone capture and native Web Audio resampling. */

/** Capture failure whose message is localized by the caller. */
export class RecordingError extends Error {
  constructor(readonly kind: 'unavailable' | 'permission' | 'empty' | 'cancelled' | 'interrupted' | 'deviceMissing') { super(kind); this.name = 'RecordingError' }
}

/**
 * Encode mono floating-point samples as the canonical PCM16 WAV accepted by the Host.
 * @param samples - native-resampled 16 kHz mono samples.
 * @returns complete little-endian WAV bytes.
 */
export function encodeWave(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string): void => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i) }
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (const [i, sample] of samples.entries()) {
    const value = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

/**
 * Encode the binary recording for the existing JSON Remote carrier.
 * @param bytes - complete recording.
 * @returns base64 with no data URL prefix.
 */
export function audioBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

const TARGET_SAMPLE_RATE = 16000

/**
 * Resample mono floating-point audio using linear interpolation.
 * @param input - source samples at `fromRate`.
 * @param fromRate - source sample rate in Hz.
 * @param toRate - destination sample rate in Hz.
 * @returns copied or resampled mono buffer.
 */
function resampleMono(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (input.length === 0 || fromRate === toRate) return new Float32Array(input)
  const ratio = fromRate / toRate
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Float32Array(outputLength)
  for (let i = 0; i < outputLength; i++) {
    const position = i * ratio
    const index = Math.floor(position)
    const next = Math.min(index + 1, input.length - 1)
    const fraction = position - index
    const first = input[index] as number
    const second = input[next] as number
    output[i] = first + (second - first) * fraction
  }
  return output
}

/**
 * Decode an audio file or blob into canonical 16 kHz mono PCM16 WAV bytes.
 * @param file - browser audio file or blob (.wav, .mp3, .m4a, .ogg, .webm, .flac).
 * @param maxDurationSeconds - truncate decoded audio to the Host duration limit.
 * @returns complete little-endian PCM16 WAV bytes.
 */
export async function decodeAudioFileToWave(file: Blob, maxDurationSeconds: number): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof AudioContext === 'undefined' || typeof OfflineAudioContext === 'undefined') {
    throw new RecordingError('unavailable')
  }
  const bytes = await file.arrayBuffer()
  if (bytes.byteLength === 0) throw new RecordingError('empty')
  const context = new AudioContext()
  try {
    const decoded = await context.decodeAudioData(bytes)
    if (decoded.duration <= 0) throw new RecordingError('empty')
    const frames = Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * TARGET_SAMPLE_RATE))
    const offline = new OfflineAudioContext(1, frames, TARGET_SAMPLE_RATE)
    const source = offline.createBufferSource()
    source.buffer = decoded
    source.connect(offline.destination)
    source.start()
    const resampled = await offline.startRendering()
    return encodeWave(resampled.getChannelData(0))
  } finally {
    try {
      if (context.state !== 'closed') await context.close()
    } catch (_err) {
      // Closing the decoder context must not mask decoded audio or the original decode error.
    }
  }
}

/** One microphone acquisition, including a permission prompt that may settle after cancellation. */
export class Recording {
  private stream: MediaStream | undefined
  private recorder: MediaRecorder | undefined
  private context: AudioContext | undefined
  private source: MediaStreamAudioSourceNode | undefined
  private analyser: AnalyserNode | undefined
  private processor: ScriptProcessorNode | undefined
  private muteGain: GainNode | undefined
  private samples = new Float32Array(256)
  private pcmChunks: Float32Array[] = []
  private pcmLength = 0
  private chunks: Blob[] = []
  private readonly lifetime = new AbortController()
  private disposal: Promise<void> | undefined

  constructor(private readonly onDispose: () => void, private readonly deviceId = '') {}

  /**
   * Acquire the selected microphone without recording or playing audio.
   * @param onError - receives device interruptions before resource release completes.
   * @returns after the level analyser starts; cancelled grants release their tracks immediately.
   */
  async preview(onError?: (error: RecordingError) => void): Promise<void> {
    const devices = (navigator as Partial<Navigator>).mediaDevices
    if (!devices) throw new RecordingError('unavailable')
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true,
        ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }) }, video: false })
    } catch (error) {
      if (error instanceof DOMException) {
        if (error.name === 'NotAllowedError') throw new RecordingError('permission')
        if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new RecordingError('deviceMissing')
      }
      throw error
    }
    if (this.lifetime.signal.aborted) { stream.getTracks().forEach((track) => { track.stop() }); throw new RecordingError('cancelled') }
    this.stream = stream
    try {
      this.context = new AudioContext()
      this.analyser = this.context.createAnalyser()
      this.analyser.fftSize = this.samples.length
      this.source = this.context.createMediaStreamSource(stream)
      this.source.connect(this.analyser)
      for (const track of stream.getTracks()) track.addEventListener('ended', () => {
        this.interrupted(onError)
      }, { signal: this.lifetime.signal })
    } catch (error) { await this.dispose(); throw error }
  }

  /**
   * Acquire the selected microphone and record audio for transcription.
   * @param onError - receives failures during capture, before asynchronous resource release finishes.
   * @returns after capture starts; a cancelled permission grant immediately releases its tracks.
   */
  async start(onError?: (error: RecordingError) => void): Promise<void> {
    if (typeof MediaRecorder === 'undefined') throw new RecordingError('unavailable')
    await this.preview(onError)
    if (this.lifetime.signal.aborted) throw new RecordingError('cancelled')
    try {
      this.recorder = new MediaRecorder(this.stream as MediaStream)
      this.recorder.ondataavailable = (event) => { if (!this.lifetime.signal.aborted && event.data.size > 0) this.chunks.push(event.data) }
      this.recorder.onerror = () => { this.interrupted(onError) }
      this.recorder.start()
      this.attachPcmTap(this.context as AudioContext, this.source as MediaStreamAudioSourceNode)
    } catch (error) { await this.dispose(); throw error }
  }

  private attachPcmTap(context: AudioContext, source: MediaStreamAudioSourceNode): void {
    if (typeof context.createScriptProcessor !== 'function' || typeof context.createGain !== 'function') return
    const processor = context.createScriptProcessor(4096, 1, 1)
    const muteGain = context.createGain()
    muteGain.gain.value = 0
    processor.onaudioprocess = (event: AudioProcessingEvent) => {
      if (this.lifetime.signal.aborted) return
      const input = event.inputBuffer.getChannelData(0)
      if (input.length === 0) return
      const resampled = resampleMono(input, context.sampleRate, TARGET_SAMPLE_RATE)
      this.pcmChunks.push(resampled)
      this.pcmLength += resampled.length
    }
    source.connect(processor)
    processor.connect(muteGain)
    muteGain.connect(context.destination)
    this.processor = processor
    this.muteGain = muteGain
  }

  /**
   * Encode accumulated 16 kHz mono PCM samples into a live WAV snapshot without stopping the microphone.
   * @param maxDurationSeconds - truncate the snapshot to the Host duration limit.
   * @returns canonical PCM16 WAV bytes, or undefined before the PCM tap has captured samples.
   */
  snapshotWave(maxDurationSeconds: number): Uint8Array<ArrayBuffer> | undefined {
    if (this.pcmLength === 0) return undefined
    const maxSamples = Math.max(1, Math.floor(maxDurationSeconds * TARGET_SAMPLE_RATE))
    const merged = new Float32Array(Math.min(this.pcmLength, maxSamples))
    let offset = 0
    for (const chunk of this.pcmChunks) {
      if (offset >= merged.length) break
      const count = Math.min(chunk.length, merged.length - offset)
      merged.set(chunk.subarray(0, count), offset)
      offset += count
    }
    return encodeWave(merged)
  }

  private interrupted(onError: ((error: RecordingError) => void) | undefined): void {
    if (this.lifetime.signal.aborted) return
    void this.dispose().catch(() => undefined)
    try { onError?.(new RecordingError('interrupted')) } catch (error) {
      console.error('Speech recording error handler failed', error)
    }
  }

  /**
   * Read the live microphone signal.
   * @returns the measured RMS level, or zero outside capture.
   */
  amplitude(): number {
    if (!this.analyser) return 0
    this.analyser.getFloatTimeDomainData(this.samples)
    let sum = 0
    for (const sample of this.samples) sum += sample * sample
    return Math.sqrt(sum / this.samples.length)
  }

  /**
   * Identify the input actually acquired by this operation.
   * @returns the audio track's name and device group, or undefined outside capture.
   */
  deviceInfo(): Pick<MediaDeviceInfo, 'label' | 'groupId'> | undefined {
    const track = this.stream?.getAudioTracks()[0]
    return track ? { label: track.label, groupId: track.getSettings().groupId ?? '' } : undefined
  }

  /**
   * Finish capture and resample the recording.
   * @param maxDurationSeconds - truncate timer overshoot to the Host limit.
   * @returns one recording after the final MediaRecorder chunk arrives.
   */
  async stop(maxDurationSeconds: number): Promise<Uint8Array<ArrayBuffer>> {
    const recorder = this.recorder
    const context = this.context
    if (!recorder || !context || recorder.state !== 'recording') { await this.dispose(); throw new RecordingError('empty') }
    try {
      await new Promise<void>((resolve, reject) => {
        recorder.onstop = () => { resolve() }
        recorder.onerror = () => { reject(new RecordingError('empty')) }
        recorder.stop()
      })
      this.stream?.getTracks().forEach((track) => { track.stop() })
      this.lifetime.signal.throwIfAborted()
      const blob = new Blob(this.chunks, { type: recorder.mimeType })
      if (blob.size === 0) throw new RecordingError('empty')
      const decoded = await context.decodeAudioData(await blob.arrayBuffer())
      this.lifetime.signal.throwIfAborted()
      const offline = new OfflineAudioContext(1, Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16000)), 16000)
      const source = offline.createBufferSource()
      source.buffer = decoded
      source.connect(offline.destination)
      source.start()
      const resampled = await offline.startRendering()
      this.lifetime.signal.throwIfAborted()
      return encodeWave(resampled.getChannelData(0))
    } finally { await this.dispose() }
  }

  /**
   * Release this recording and invalidate pending permission grants.
   * @returns the shared release promise, including any AudioContext close failure.
   */
  dispose(): Promise<void> {
    if (!this.disposal) {
      const closing = Promise.withResolvers<void>()
      this.disposal = closing.promise
      void this.release().then(closing.resolve, closing.reject)
    }
    return this.disposal
  }

  private async release(): Promise<void> {
    this.lifetime.abort(new RecordingError('cancelled'))
    if (this.recorder?.state === 'recording') this.recorder.stop()
    this.stream?.getTracks().forEach((track) => { track.stop() })
    this.stream = undefined
    const context = this.context
    this.context = undefined
    this.source?.disconnect()
    this.source = undefined
    if (this.processor) {
      this.processor.onaudioprocess = null
      this.processor.disconnect()
      this.processor = undefined
    }
    this.muteGain?.disconnect()
    this.muteGain = undefined
    this.analyser = undefined
    this.pcmChunks = []
    this.pcmLength = 0
    this.chunks = []
    try { if (context && context.state !== 'closed') await context.close() }
    finally { this.onDispose() }
  }
}
