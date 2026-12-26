/** Client-side parsing and context token extraction for speech recognition hotwords. */

/** Default maximum number of client-side hotwords forwarded per transcription request. */
export const MAX_CLIENT_HOTWORDS = 24

const SPLIT_PATTERN = /[,，;；\r\n]+/u
const URL_PATTERN = /https?:\/\/\S+/giu
const CONTEXT_TOKEN_PATTERN = new RegExp(
  [
    '\\b(?:[A-Za-z_][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+)+',
    '[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+',
    '[A-Z]{2,}[A-Za-z0-9]*',
    '[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*)\\b',
  ].join('|'),
  'g',
)

function dedupe(terms: readonly string[], limit: number): string[] {
  if (limit <= 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of terms) {
    const term = raw.trim()
    if (term === '') continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(term)
    if (result.length >= limit) break
  }
  return result
}

/**
 * Parse comma-, semicolon-, or newline-delimited user hotwords.
 * @param raw - raw custom hotwords text entered in voice settings.
 * @returns trimmed, case-insensitively deduplicated terms preserving first casing.
 */
export function parseCustomHotwords(raw: string): string[] {
  return dedupe(raw.split(SPLIT_PATTERN), Number.POSITIVE_INFINITY)
}

/**
 * Extract code identifiers, dotted filenames, and uppercase acronyms from text while excluding URLs.
 * @param text - current composer draft or attachment filename.
 * @returns unique extracted context tokens in appearance order.
 */
export function extractContextHotwords(text: string): string[] {
  const withoutUrls = text.replace(URL_PATTERN, ' ')
  const matches = withoutUrls.match(CONTEXT_TOKEN_PATTERN)
  return matches ? dedupe(matches, Number.POSITIVE_INFINITY) : []
}

/**
 * Combine user-configured hotwords ahead of extracted context tokens.
 * @param customRaw - raw custom hotwords string from preferences.
 * @param contextText - optional draft text or filename providing domain tokens.
 * @param limit - maximum number of hotwords to return (defaults to {@link MAX_CLIENT_HOTWORDS}).
 * @returns deduplicated hotwords capped at {@link limit}.
 */
export function collectClientHotwords(
  customRaw: string,
  contextText?: string,
  limit: number = MAX_CLIENT_HOTWORDS,
): string[] {
  const custom = parseCustomHotwords(customRaw)
  const context = contextText ? extractContextHotwords(contextText) : []
  return dedupe([...custom, ...context], limit)
}
