import http from 'node:http'
import https from 'node:https'

export interface HttpPostRetryOptions {
  /** Maximum number of retry attempts after the initial request (default: 0). */
  limit?: number
  /** HTTP status codes that trigger a retry (default: [429, 502, 503, 504]). */
  statusCodes?: readonly number[]
  /** Upper bound in ms for exponential backoff delay (default: 5000). */
  backoffLimitMs?: number
}

export interface HttpPostOptions {
  body?: Uint8Array | Buffer
  headers?: Readonly<Record<string, string>>
  agent?: http.Agent | https.Agent
  signal?: AbortSignal
  /** Maximum allowed response body size in bytes (default: 4 MiB). */
  maxResponseBytes?: number
  retry?: HttpPostRetryOptions
}

export interface HttpPostResponse {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

const DEFAULT_RETRY_STATUSES = new Set([429, 502, 503, 504])
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function parseRetryAfterMs(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) return undefined
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const dateMs = Date.parse(raw)
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now())
  return undefined
}

function sleepCancellable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function singlePost(
  url: URL,
  body: Buffer,
  headers: Record<string, string>,
  agent: http.Agent | https.Agent | undefined,
  maxResponseBytes: number,
  signal?: AbortSignal,
): Promise<HttpPostResponse> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal))

  return new Promise<HttpPostResponse>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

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
      },
      (res) => {
        const chunks: Buffer[] = []
        let transferred = 0

        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          transferred += buf.byteLength
          if (transferred > maxResponseBytes) {
            const err = new Error(`Response body exceeded limit of ${maxResponseBytes} bytes`)
            req.destroy(err)
            res.destroy(err)
            finish(() => reject(err))
            return
          }
          chunks.push(buf)
        })

        res.on('end', () => {
          finish(() =>
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks, transferred),
            }),
          )
        })

        res.on('error', (err) => {
          finish(() => reject(err))
        })
      },
    )

    const onAbort = () => {
      const err = createAbortError(signal!)
      req.destroy(err)
      finish(() => reject(err))
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', (err) => {
      finish(() => reject(err))
    })

    req.end(body)
  })
}

/**
 * Zero-dependency cancellable HTTP(S) POST helper replacing `got.post` for OTLP/API exports.
 * Never follows redirects, enforces a strict response byte cap, and supports cancellable retries.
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
    const delayMs = retryAfter !== undefined ? Math.min(backoffLimitMs, retryAfter) : computedBackoff
    await sleepCancellable(delayMs, options.signal)
  }
}
