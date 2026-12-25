/** Bounded HTTP reads for skill sources: refused hosts, timeouts, and byte limits. */

import { isBlockedSkillHost } from '@deepseek-ai/dsh-skill-audit'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Bounds every source read obeys. */
export interface HttpLimits {
  /** Longest one request may take. */
  readonly timeoutMs: number
  /** Most bytes one response body may hold. */
  readonly maxBytes: number
  /** Hosts refused before a request is made. */
  readonly blockedHosts: readonly string[]
}

/** One fetched JSON document: the bytes it arrived as and the value they parse to. */
export interface JsonDocument {
  readonly bytes: Uint8Array
  readonly value: unknown
}

/** Message of one failure, whatever was thrown. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Parse one absolute http(s) URL.
 * @param address - the address a source or an index entry declares.
 * @returns the parsed URL, or `null` when the address is relative or names another scheme.
 */
export function parseHttpUrl(address: string): URL | null {
  const url = URL.parse(address)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') ? url : null
}

/**
 * Read one absolute http(s) URL within its bounds.
 * @param url - absolute URL to read.
 * @param limits - timeout, byte bound, and refused hosts.
 * @param signal - aborts the read with the caller's lifetime.
 * @returns the whole body, at most `limits.maxBytes` long.
 * @throws {RemoteError} `skill-market/blocked-host` for a refused host, `skill-market/fetch-failed` for a network
 *   failure, timeout, or non-2xx status, and `skill-market/too-large` for a body past the byte bound.
 */
export async function readUrl(url: string, limits: HttpLimits, signal: AbortSignal): Promise<Uint8Array> {
  if (isBlockedSkillHost(url, limits.blockedHosts)) {
    // A blocked host parsed, so reading its name back cannot fail.
    const host = new URL(url).hostname
    throw new RemoteError('skill-market/blocked-host', `${host} is not an allowed skill host`, { url, host })
  }
  const timed = AbortSignal.any([signal, AbortSignal.timeout(limits.timeoutMs)])
  let response: Response
  try {
    response = await fetch(url, { signal: timed, redirect: 'follow' })
  } catch (error) {
    const reason = messageOf(error)
    throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${url}: ${reason}`, { url, reason }, { cause: error })
  }
  const tooLarge = (): RemoteError<'skill-market/too-large'> => new RemoteError(
    'skill-market/too-large', `${url} exceeds ${String(limits.maxBytes)} bytes`, { url, limit: limits.maxBytes },
  )
  if (!response.ok) {
    await response.body?.cancel()
    const reason = `HTTP ${String(response.status)}`
    throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${url}: ${reason}`, { url, reason })
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limits.maxBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  const body = response.body
  if (body === null) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limits.maxBytes) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof RemoteError) throw error
    const reason = messageOf(error)
    throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${url}: ${reason}`, { url, reason }, { cause: error })
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * Read one URL and parse its body as JSON.
 * @param url - absolute URL to read.
 * @param limits - timeout, byte bound, and refused hosts.
 * @param signal - aborts the read with the caller's lifetime.
 * @returns the response bytes and the value they parse to.
 * @throws {RemoteError} the `readUrl` failures, and `skill-market/invalid-index` when the body is not JSON.
 */
export async function readJson(url: string, limits: HttpLimits, signal: AbortSignal): Promise<JsonDocument> {
  const bytes = await readUrl(url, limits, signal)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch (error) {
    throw new RemoteError('skill-market/invalid-index', `${url} is not a JSON document`, { url, reason: 'invalid-json' }, { cause: error })
  }
  return { bytes, value }
}
