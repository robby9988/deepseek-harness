/** Lazy CPU OCR for a selected window; blocking native calls belong in a disposable helper. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { WindowCaptureOptions, CapturedWindow } from './capture.js'

/** Installed-language selection and bounded text; omission uses the user's installed OCR languages. */
export interface WindowOcrOptions { language?: string; maxWords: number; maxTextChars: number }
/** Recognized word and physical-pixel coordinates relative to the captured region. */
export interface WindowOcrWord { text: string; left: number; top: number; width: number; height: number }
/** Text-only OCR result; pixel bytes stay in the isolated helper process. */
export interface WindowOcrResult extends Omit<CapturedWindow, 'png'> {
  language: string
  text: string
  words: WindowOcrWord[]
  truncated: boolean
}

/** Native loading, input, acquisition, recognition, or response failure. */
export class OcrError extends Error {
  override readonly name = 'OcrError'
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeOcr { ocrSupported(): unknown; ocrWindow(capture: WindowCaptureOptions, options: WindowOcrOptions): unknown }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function nativeOcr(value: unknown): value is NativeOcr {
  return object(value) && typeof value.ocrSupported === 'function' && typeof value.ocrWindow === 'function'
}
function integer(value: unknown, max: number, min = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}
function handle(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(value)
    && BigInt(value) > 0n && BigInt(value) <= 0xffffffffffffffffn
}
function region(value: unknown): value is CapturedWindow['region'] {
  return object(value) && integer(value.left, 0x7fffffff, 0) && integer(value.top, 0x7fffffff, 0)
    && integer(value.width, 0x7fffffff) && integer(value.height, 0x7fffffff)
}
function protocol(message: string): never { throw new OcrError('OCR_PROTOCOL_ERROR', message) }
function load(): NativeOcr {
  if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new OcrError('OCR_UNAVAILABLE', 'Local OCR requires Windows x64 or arm64.')
  }
  let value: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    value = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) { throw new OcrError('OCR_UNAVAILABLE', 'The prebuilt Windows OCR addon could not be loaded.', { cause }) }
  if (!nativeOcr(value)) {
    protocol('The Windows addon has no compatible OCR interface.')
  }
  return value
}

/**
 * Probe package identity and an installed CPU OCR language without capturing pixels.
 * @returns false off Windows or without package identity and an installed OCR language.
 */
export function ocrSupported(): boolean {
  if (process.platform !== 'win32') return false
  const value = load().ocrSupported()
  if (typeof value !== 'boolean') protocol('The OCR addon returned an invalid availability result.')
  return value
}

/**
 * Recognize a selected window/crop with Windows.Media.Ocr; no NPU or network is used.
 * @param capture - explicit HWND/PID, optional crop, and acquisition/image budgets.
 * @param options - installed language choice and text/word budgets.
 * @returns detached text and word rectangles; truncation preserves complete words.
 */
export function ocrWindow(capture: WindowCaptureOptions, options: WindowOcrOptions): WindowOcrResult {
  if (!object(capture) || !handle(capture.windowHandle) || !integer(capture.processId, 0xffffffff)
    || (capture.region !== undefined && !region(capture.region))
    || !integer(capture.maxFramePixels, 67_108_864) || !integer(capture.maxImagePixels, 67_108_864)
    || !integer(capture.maxDimension, 16_384) || !integer(capture.maxImageBytes, 16_777_216)
    || !integer(capture.timeoutMs, 300_000) || !object(options)
    || !integer(options.maxWords, 10_000) || !integer(options.maxTextChars, 1_000_000)
    || (options.language !== undefined && (typeof options.language !== 'string' || !/^[A-Za-z0-9-]{1,85}$/.test(options.language)))) {
    throw new OcrError('OCR_INVALID_ARGUMENT', 'Invalid OCR target, language, or acquisition/text budget.')
  }
  const response = load().ocrWindow(capture, options)
  if (!object(response)) protocol('The OCR addon returned an invalid envelope.')
  if (response.error !== undefined) {
    if (response.value !== undefined || !object(response.error) || typeof response.error.code !== 'string'
      || !/^(?:OCR|CAPTURE)_(?:INVALID_ARGUMENT|UNAVAILABLE|WINDOW_UNAVAILABLE|ACCESS_DENIED|TIMEOUT|RESULT_LIMIT|OPERATION_FAILED|WORKER_FAILED|PROTOCOL_ERROR)$/.test(response.error.code)
      || typeof response.error.message !== 'string' || response.error.message.length > 32_768) protocol('The OCR addon returned an invalid failure.')
    throw new OcrError(response.error.code, response.error.message)
  }
  const value = response.value
  if (!object(value) || !handle(value.windowHandle) || BigInt(value.windowHandle) !== BigInt(capture.windowHandle)
    || value.processId !== capture.processId || !integer(value.sourceWidth, capture.maxDimension)
    || !integer(value.sourceHeight, capture.maxDimension) || value.sourceWidth * value.sourceHeight > capture.maxFramePixels
    || !region(value.region) || value.region.left + value.region.width > value.sourceWidth
    || value.region.top + value.region.height > value.sourceHeight || value.region.width * value.region.height > capture.maxImagePixels
    || typeof value.language !== 'string' || !/^[A-Za-z0-9-]{1,85}$/.test(value.language)
    || typeof value.text !== 'string' || value.text.length > options.maxTextChars
    || typeof value.truncated !== 'boolean' || !Array.isArray(value.words) || value.words.length > options.maxWords) {
    protocol('The OCR addon returned invalid identity, dimensions, language, or text.')
  }
  const actualRegion = value.region
  const expected = capture.region ?? { left: 0, top: 0, width: value.sourceWidth, height: value.sourceHeight }
  if (Object.entries(expected).some(([key, coordinate]) => actualRegion[key as keyof typeof expected] !== coordinate)) {
    protocol('The OCR addon returned a different capture region.')
  }
  const words: WindowOcrWord[] = []
  let total = 0
  for (const entry of value.words) {
    if (!object(entry) || typeof entry.text !== 'string' || entry.text.length > options.maxTextChars
      || ![entry.left, entry.top, entry.width, entry.height].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
      || typeof entry.left !== 'number' || typeof entry.top !== 'number' || typeof entry.width !== 'number' || typeof entry.height !== 'number'
      || entry.left + entry.width > value.region.width + 1 || entry.top + entry.height > value.region.height + 1) {
      protocol('The OCR addon returned an invalid word.')
    }
    total += entry.text.length + (words.length === 0 ? 0 : 1)
    if (total > options.maxTextChars) protocol('OCR words exceeded the complete text budget.')
    words.push({ text: entry.text, left: entry.left, top: entry.top, width: entry.width, height: entry.height })
  }
  if (words.map(word => word.text).join(' ') !== value.text) protocol('OCR text did not match its recognized words.')
  return {
    windowHandle: value.windowHandle, processId: capture.processId, sourceWidth: value.sourceWidth, sourceHeight: value.sourceHeight,
    region: { ...value.region }, language: value.language, text: value.text, words, truncated: value.truncated,
  }
}
