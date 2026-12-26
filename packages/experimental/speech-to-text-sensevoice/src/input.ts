/** Local model language support, hotword sanitization, and input validation. */
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'
import type { LocalSpeechModelFamily } from './config.ts'

/** Language hints accepted by SenseVoice provider metadata and native inference. */
export const languages: readonly string[] = ['auto', 'zh', 'en', 'yue', 'ja', 'ko']

const qwen3Languages: readonly string[] = ['auto', 'zh', 'en', 'yue', 'ja', 'ko', 'es', 'fr', 'de', 'ru', 'pt']
const funasrNanoLanguages: readonly string[] = ['auto', 'zh', 'en', 'ja']

const qwen3LanguageNames: Readonly<Record<string, string>> = {
  auto: '', zh: 'Chinese', en: 'English', yue: 'Cantonese', ja: 'Japanese', ko: 'Korean',
  es: 'Spanish', fr: 'French', de: 'German', ru: 'Russian', pt: 'Portuguese',
}
const funasrNanoLanguageNames: Readonly<Record<string, string>> = {
  auto: '', zh: '中文', en: '英文', ja: '日文',
}
const asciiIdentifierPattern = /^[A-Za-z][A-Za-z0-9._-]{1,}$/

/**
 * Return the supported language hints for one local model family.
 * @param family - configured local speech model family.
 * @returns immutable list of accepted language hints including `auto`.
 */
export function languagesForModel(family: LocalSpeechModelFamily): readonly string[] {
  switch (family) {
    case 'qwen3-asr': return qwen3Languages
    case 'funasr-nano': return funasrNanoLanguages
    case 'sensevoice': return languages
  }
}

/**
 * Translate a canonical language code into the hint string expected by the native recognizer.
 * @param family - configured local speech model family.
 * @param language - validated language hint code.
 * @returns recognizer-specific language option value.
 */
export function mapLanguageHint(family: LocalSpeechModelFamily, language: string): string {
  switch (family) {
    case 'qwen3-asr': return qwen3LanguageNames[language] ?? ''
    case 'funasr-nano': return funasrNanoLanguageNames[language] ?? ''
    case 'sensevoice': return language
  }
}

/**
 * Sanitize, deduplicate case-insensitively, and bound contextual hotwords.
 * @param hotwords - optional caller-supplied terms.
 * @param limit - maximum retained terms.
 * @returns cleaned hotword list preserving first-seen casing.
 */
export function normalizeHotwords(hotwords: readonly string[] | undefined, limit: number): string[] {
  if (!hotwords || limit <= 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of hotwords) {
    const cleaned = raw.replace(/[,[\]{}()<>\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(cleaned)
    if (result.length >= limit) break
  }
  return result
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Restore canonical casing for exact ASCII identifier hotwords without altering substrings.
 * @param text - decoded transcript text.
 * @param hotwords - sanitized canonical hotwords.
 * @returns text with whole-word ASCII identifier matches normalized to hotword casing.
 */
export function applyHotwordCasing(text: string, hotwords: readonly string[]): string {
  if (!text || hotwords.length === 0) return text
  const canonical = new Map<string, string>()
  for (const word of hotwords) {
    if (asciiIdentifierPattern.test(word)) canonical.set(word.toLowerCase(), word)
  }
  if (canonical.size === 0) return text
  const alternatives = [...canonical.values()].sort((a, b) => b.length - a.length).map(escapeRegExp)
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${alternatives.join('|')})(?![A-Za-z0-9_])`, 'gi')
  return text.replace(pattern, match => canonical.get(match.toLowerCase()) as string)
}

/** A request rejected before native inference; the loaded worker remains reusable. */
export class SpeechInputError extends Error {}

/**
 * Validate a recording before touching the native recognizer.
 * @param audio - untrusted WAV request bytes.
 * @param language - requested language hint.
 * @param maxAudioBytes - configured worker byte limit.
 * @param supportedLanguages - accepted language codes for the active model family.
 * @returns validated audio duration in seconds; invalid inputs throw SpeechInputError.
 */
export function validateInput(audio: Uint8Array, language: string, maxAudioBytes: number,
  supportedLanguages: readonly string[] = languages): number {
  if (!supportedLanguages.includes(language)) throw new SpeechInputError('Unsupported SenseVoice language')
  if (audio.byteLength > maxAudioBytes) throw new SpeechInputError('Speech audio exceeds the worker byte limit')
  try { return validateWave(audio, maxAudioBytes / 32000) }
  catch (error) { throw new SpeechInputError('Invalid speech WAV', { cause: error }) }
}
