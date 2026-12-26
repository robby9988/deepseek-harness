/** Lightweight spoken-text cleanup that preserves code tokens, paths, and URLs. */

const BACKTICK_SPAN = /(`[^`]*`)/gu
const CHINESE_LEADING_OR_INTERJECTED = /(^|[\s，、。！？；：,.!?;:])(?:嗯|呃|那个|就是说)(?:[，、,；;]+\s*)/gu
const CHINESE_STANDALONE_START = /^(?:嗯|呃|就是说)\s+/u
const ENGLISH_INTERJECTED = /(^|[\s，。！？；：,.!?;:])(?:um|uh|er)(?:[,，;；]+\s*)/giu
const REPEATED_SPACES = /[ \t]{2,}/gu
const SPACE_BEFORE_CJK_PUNCT = /[ \t]+([，。！？；：、）】》」』])/gu

function polishProseSegment(segment: string): string {
  let text = segment
  let previous = ''
  while (text !== previous) {
    previous = text
    text = text.replace(CHINESE_LEADING_OR_INTERJECTED, '$1')
    text = text.replace(CHINESE_STANDALONE_START, '')
    text = text.replace(ENGLISH_INTERJECTED, '$1')
  }
  return text.replace(REPEATED_SPACES, ' ').replace(SPACE_BEFORE_CJK_PUNCT, '$1')
}

/**
 * Remove isolated filler words and stray spacing while leaving inline code spans untouched.
 * @param text - raw transcript text from the recognizer.
 * @param enabled - when false, returns `text` verbatim.
 * @returns cleaned text suitable for insertion into the composer draft.
 */
export function polishSpokenText(text: string, enabled: boolean): string {
  if (!enabled) return text
  const parts = text.split(BACKTICK_SPAN)
  const polished = parts.map((part, index) => (index % 2 === 1 ? part : polishProseSegment(part))).join('')
  return polished.trim()
}
