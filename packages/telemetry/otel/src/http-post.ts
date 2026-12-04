/** Bounded, cancellable HTTP exports with decoded response bodies. */
import http from 'node:http'
import https from 'node:https'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

/** Retry budget and eligible HTTP responses; connection errors are not retried. */
export interface HttpPostRetryOptions {
  /** Maximum number of retry attempts after the initial request (default: 0). */
  limit?: number
  /** HTTP status codes that trigger a retry (default: [429, 502, 503, 504]). */
  statusCodes?: readonly number[]
  /** Upper bound in ms for exponential backoff delay (default: 5000). */
  backoffLimitMs?: number
}

/** Caller-owned payload, agent, cancellation and response limits for one export. */
export interface HttpPostOptions {
  body?: Uint8Array | Buffer
  headers?: Readonly<Record<string, string>>
  agent?: http.Agent | https.Agent
  signal?: AbortSignal
  /** Maximum decoded response body size in bytes (default: 4 MiB). */
  maxResponseBytes?: number
  retry?: HttpPostRetryOptions
}

/** Status and original headers with the decoded response body. */
export interface HttpPostResponse {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

const DEFAULT_RETRY_STATUSES = new Set([429, 502, 503, 504])
const BODYLESS_STATUSES = new Set([204, 205, 304])
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function requestError(error: Error): Error {
  return error.name === 'AbortError' && error.cause instanceof Error ? error.cause : error
}

function parseRetryAfterMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const dateMs = Date.parse(raw)
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now())
  return undefined
}

function singlePost(
  url: URL,
  body: Buffer,
  headers: Record<string, string>,
  agent: http.Agent | https.Agent | undefined,
  maxResponseBytes: number,
  signal?: AbortSignal,
): Promise<HttpPostResponse> {
  return new Promise<HttpPostResponse>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-length': String(body.byteLength),
          ...headers,
        },
        agent,
        signal,
      },
      (res) => {
        // Node sets statusCode on an HTTP response and handles interim 1xx responses separately.
        const statusCode = res.statusCode as number
        const chunks: Buffer[] = []
        let receivedBytes = 0
        let transferred = 0
        res.on('data', (chunk: Buffer) => { receivedBytes += chunk.byteLength })
        const sink = new Writable({
          write(chunk: Buffer, _encoding, callback) {
            transferred += chunk.byteLength
            if (transferred > maxResponseBytes) {
              callback(new Error(`Response body exceeded limit of ${maxResponseBytes} bytes`))
              return
            }
            chunks.push(chunk)
            callback()
          },
        })
        const encoding = BODYLESS_STATUSES.has(statusCode) ? undefined : res.headers['content-encoding']?.trim().toLowerCase()
        const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
          : encoding === 'deflate' ? createInflate()
            : encoding === 'br' ? createBrotliDecompress() : undefined
        // Pipeline propagates disconnects and decoder failures in both directions.
        const reading = decoder ? pipeline(res, decoder, sink) : pipeline(res, sink)
        const complete = () => {
          resolve({ statusCode, headers: res.headers, body: Buffer.concat(chunks, transferred) })
        }
        void reading.then(
          complete,
          (error: unknown) => {
            // Some collectors retain Content-Encoding on a completely empty response.
            if (receivedBytes === 0 && res.complete && (error as NodeJS.ErrnoException).code === 'Z_BUF_ERROR') complete()
            else reject(requestError(error as Error))
          },
        )
      },
    )

    req.on('error', (error: Error) => { reject(requestError(error)) })

    req.end(body)
  })
}

/**
 * Send a cancellable ordinary-event HTTP(S) export.
 * Never follows redirects; gzip, deflate and Brotli responses are bounded after decompression.
 * Empty HTTP responses are accepted even when they retain Content-Encoding.
 * @param urlInput - HTTP or HTTPS collector URL.
 * @param options - payload, headers, caller-owned agent, cancellation and retry budget.
 * @returns The final HTTP response, including non-success statuses.
 * @throws On cancellation, network or decompression failure, or a response exceeding the byte cap.
 */
export async function postBuffer(urlInput: string | URL, options: HttpPostOptions = {}): Promise<HttpPostResponse> {
  const url = typeof urlInput === 'string' ? new URL(urlInput) : urlInput
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`Unsupported protocol: ${url.protocol}`)
  }

  const body = options.body ? Buffer.from(options.body.buffer, options.body.byteOffset, options.body.byteLength) : Buffer.alloc(0)
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const retryLimit = Math.max(0, options.retry?.limit ?? 0)
  const retryStatuses = options.retry?.statusCodes ? new Set(options.retry.statusCodes) : DEFAULT_RETRY_STATUSES
  const backoffLimitMs = options.retry?.backoffLimitMs ?? 5000

  let attempt = 0
  while (true) {
    options.signal?.throwIfAborted()
    const response = await singlePost(url, body, headers, options.agent, maxResponseBytes, options.signal)
    if (!retryStatuses.has(response.statusCode) || attempt >= retryLimit) {
      return response
    }
    attempt += 1
    const retryAfter = parseRetryAfterMs(response.headers['retry-after'])
    const computedBackoff = Math.min(backoffLimitMs, 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100))
    const delayMs = retryAfter ?? computedBackoff
    await wait(delayMs, undefined, { signal: options.signal }).catch((error: unknown) => {
      throw requestError(error as Error)
    })
  }
}
