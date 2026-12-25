/** Bounded HTTP reads for skill sources: refused hosts, timeouts, and byte limits. */

import { isBlockedSkillHost } from '@deepseek-ai/dsh-skill-audit'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Default maximum redirect hops followed when reading one URL. */
const DEFAULT_MAX_REDIRECTS = 5

/** Hostnames always refused unless `allowPrivateHosts` is explicitly enabled. */
const PRIVATE_HOSTNAMES: readonly string[] = ['localhost', 'metadata.google.internal', 'metadata.goog']

/** Bounds every source read obeys. */
export interface HttpLimits {
  /** Longest one request may take. */
  readonly timeoutMs: number
  /** Most bytes one response body may hold. */
  readonly maxBytes: number
  /** Hosts refused before a request is made. */
  readonly blockedHosts: readonly string[]
  /** Most redirect hops followed manually; defaults to 5. */
  readonly maxRedirects?: number
  /** Allow loopback, private, link-local, and metadata addresses; defaults to `false`. */
  readonly allowPrivateHosts?: boolean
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

/** Whether an IPv4 address falls inside loopback, unspecified, private, CGNAT, or link-local ranges. */
function isPrivateIpv4(a: number, b: number): boolean {
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
}

/**
 * Whether a hostname or IP literal resolves to a loopback, private, link-local, or cloud metadata address.
 * @param rawHostname - raw hostname or bracketed IP literal from a parsed URL.
 * @returns whether the host falls inside a private or reserved network range.
 */
export function isPrivateOrReservedHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '')
  if (PRIVATE_HOSTNAMES.some(blocked => host === blocked || host.endsWith(`.${blocked}`))) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (ipv4 !== null) {
    return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]))
  }
  if (!host.includes(':')) return false
  if (host === '::' || host === '::1') return true
  if (/^f[cd]/u.test(host) || /^fe[89ab]/u.test(host) || /^ff/u.test(host)) return true
  const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/iu.exec(host)
  if (mappedDotted !== null) {
    return isPrivateIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]))
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(host)
  if (mappedHex !== null) {
    const high = parseInt(mappedHex[1] as string, 16)
    return isPrivateIpv4((high >> 8) & 0xff, high & 0xff)
  }
  return false
}

/**
 * Validate that one URL is an allowed absolute http(s) remote target.
 * @param address - candidate URL string.
 * @param limits - blocked-host list and optional private-host opt-in.
 * @returns the parsed URL when allowed.
 * @throws {RemoteError} `skill-market/blocked-host` for non-http(s), blocked, or disallowed private/metadata URLs.
 */
export function assertSafeRemoteUrl(
  address: string,
  limits: Pick<HttpLimits, 'blockedHosts' | 'allowPrivateHosts'>,
): URL {
  const parsed = parseHttpUrl(address)
  if (parsed === null) {
    throw new RemoteError('skill-market/blocked-host', `${address} is not an allowed skill host`, { url: address, host: address })
  }
  const host = parsed.hostname
  if (isBlockedSkillHost(parsed.href, limits.blockedHosts)) {
    throw new RemoteError('skill-market/blocked-host', `${host} is not an allowed skill host`, { url: parsed.href, host })
  }
  if (limits.allowPrivateHosts !== true && isPrivateOrReservedHost(host)) {
    throw new RemoteError('skill-market/blocked-host', `${host} is not an allowed skill host`, { url: parsed.href, host })
  }
  return parsed
}

/**
 * Read one absolute http(s) URL within its bounds, validating every redirect hop before following it.
 * @param url - absolute URL to read.
 * @param limits - timeout, byte bound, redirect cap, and refused hosts.
 * @param signal - aborts the read with the caller's lifetime.
 * @returns the whole body, at most `limits.maxBytes` long.
 * @throws {RemoteError} `skill-market/blocked-host` for a refused host or redirect target,
 *   `skill-market/fetch-failed` for a network failure, timeout, bad redirect, or non-2xx status,
 *   and `skill-market/too-large` for a body past the byte bound.
 */
export async function readUrl(url: string, limits: HttpLimits, signal: AbortSignal): Promise<Uint8Array> {
  let current = assertSafeRemoteUrl(url, limits)
  const maxRedirects = limits.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const timed = AbortSignal.any([signal, AbortSignal.timeout(limits.timeoutMs)])
  let response: Response
  for (let hops = 0;; hops += 1) {
    try {
      response = await fetch(current.href, { signal: timed, redirect: 'manual' })
    } catch (error) {
      const reason = messageOf(error)
      throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${current.href}: ${reason}`, { url: current.href, reason }, { cause: error })
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (location === null || location === '') {
        throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${current.href}: redirect without Location`, {
          url: current.href, reason: 'redirect without Location',
        })
      }
      if (hops >= maxRedirects) {
        throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${current.href}: too many redirects`, {
          url: current.href, reason: 'too many redirects',
        })
      }
      let nextHref: string
      try {
        nextHref = new URL(location, current.href).href
      } catch (error) {
        const reason = messageOf(error)
        throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${current.href}: invalid redirect ${reason}`, {
          url: current.href, reason: `invalid redirect ${reason}`,
        }, { cause: error })
      }
      current = assertSafeRemoteUrl(nextHref, limits)
      continue
    }
    break
  }
  const activeUrl = current.href
  const tooLarge = (): RemoteError<'skill-market/too-large'> => new RemoteError(
    'skill-market/too-large', `${activeUrl} exceeds ${String(limits.maxBytes)} bytes`, { url: activeUrl, limit: limits.maxBytes },
  )
  if (!response.ok) {
    await response.body?.cancel()
    const reason = `HTTP ${String(response.status)}`
    throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${activeUrl}: ${reason}`, { url: activeUrl, reason })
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
    throw new RemoteError('skill-market/fetch-failed', `Could not fetch ${activeUrl}: ${reason}`, { url: activeUrl, reason }, { cause: error })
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
