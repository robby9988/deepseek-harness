/** The ordinary-event transport owns retries, cancellation and decoded byte limits. */
import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { brotliCompressSync, deflateSync, gunzipSync, gzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { postBuffer } from '../src/http-post.ts'

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>()
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) }
})

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  try { for (const dispose of cleanup.splice(0).reverse()) await dispose() }
  finally { vi.restoreAllMocks() }
})

async function collector(listener: RequestListener) {
  const server = createServer(listener)
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('collector has no port')
  return `http://127.0.0.1:${address.port}/v1/logs`
}

describe('HTTP export', () => {
  it('preserves the payload and headers through retryable HTTP failures', async () => {
    let attempts = 0
    const bodies: string[] = []
    const url = await collector((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => {
        bodies.push(gunzipSync(Buffer.concat(chunks)).toString())
        expect(req.headers['content-encoding']).toBe('gzip')
        attempts++
        if (attempts < 3) res.writeHead(503, { 'retry-after': '0' }).end('retry')
        else res.end('{}')
      })
    })
    const result = await postBuffer(new URL(url), {
      body: gzipSync(Buffer.from('{"logs":[]}')),
      headers: { 'content-encoding': 'gzip' }, retry: { limit: 2, statusCodes: [503] },
    })
    expect(result.statusCode).toBe(200)
    expect(result.body.toString()).toBe('{}')
    expect(bodies).toEqual(['{"logs":[]}', '{"logs":[]}', '{"logs":[]}'])
  })

  it.each([
    ['gzip', gzipSync], ['x-gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync],
  ] as const)('decodes %s responses and applies the byte cap to decoded bytes', async (encoding, compress) => {
    const body = Buffer.from('{"partialSuccess":{}}')
    const url = await collector((req, res) => {
      req.resume()
      req.on('end', () => { res.writeHead(200, { 'content-encoding': encoding }).end(compress(body)) })
    })
    expect((await postBuffer(url, { maxResponseBytes: body.length })).body).toEqual(body)
    await expect(postBuffer(url, { maxResponseBytes: body.length - 1 })).rejects.toThrow('Response body exceeded limit')
  })

  it('rejects malformed compressed responses and oversized plain responses', async () => {
    const url = await collector((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url?.endsWith('/bad')) res.writeHead(200, { 'content-encoding': 'gzip' }).end('not-gzip')
        else res.end(Buffer.alloc(1024))
      })
    })
    await expect(postBuffer(`${url}/bad`)).rejects.toBeInstanceOf(Error)
    await expect(postBuffer(url, { maxResponseBytes: 1023 })).rejects.toThrow('Response body exceeded limit')
  })

  it.each([200, 204, 205, 304])('accepts empty encoded responses with HTTP %s', async (status) => {
    for (const encoding of ['gzip', 'x-gzip', 'deflate', 'br']) {
      const url = await collector((req, res) => {
        req.resume()
        req.on('end', () => { res.writeHead(status, { 'content-encoding': encoding }).end() })
      })
      const result = await postBuffer(url)
      expect(result.statusCode).toBe(status)
      expect(result.body).toEqual(Buffer.alloc(0))
    }
  })

  it('rejects nonempty truncated gzip and incomplete empty responses', async () => {
    const url = await collector((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url?.endsWith('/truncated')) {
          res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('response').subarray(0, 5))
        } else {
          res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '10' })
          res.flushHeaders()
          setImmediate(() => { res.destroy() })
        }
      })
    })
    await expect(postBuffer(`${url}/truncated`)).rejects.toMatchObject({ code: 'Z_BUF_ERROR' })
    await expect(postBuffer(url)).rejects.toBeInstanceOf(Error)
  })

  it('returns redirects and exhausted errors without following or replaying them indefinitely', async () => {
    let requests = 0
    const url = await collector((req, res) => {
      requests++
      req.resume()
      req.on('end', () => {
        if (req.url?.endsWith('/redirect')) res.writeHead(302, { location: '/elsewhere' }).end()
        else res.writeHead(503, { 'retry-after': '0' }).end()
      })
    })
    expect((await postBuffer(`${url}/redirect`, { retry: { limit: 2 } })).statusCode).toBe(302)
    expect(requests).toBe(1)
    expect((await postBuffer(url, { retry: { limit: 1 } })).statusCode).toBe(503)
    expect(requests).toBe(3)
  })

  it('honors Retry-After beyond the backoff cap and cancels the pending wait', async () => {
    let requests = 0
    const url = await collector((req, res) => {
      requests++
      req.resume()
      req.on('end', () => { res.writeHead(429, { 'retry-after': '60' }).end() })
    })
    const controller = new AbortController()
    const request = postBuffer(url, { signal: controller.signal, retry: { limit: 2, backoffLimitMs: 1 } })
    const rejection = expect(request).rejects.toThrow('cancel retry')
    await vi.waitFor(() => { expect(wait).toHaveBeenCalledWith(60_000, undefined, { signal: controller.signal }) })
    controller.abort(new Error('cancel retry'))
    await rejection
    expect(requests).toBe(1)
  })

  it('cancels an active response and a request aborted before dispatch', async () => {
    const receiving = Promise.withResolvers<undefined>()
    let requests = 0
    const url = await collector((req, res) => {
      requests++
      req.resume()
      req.on('end', () => { res.writeHead(200); res.write('partial'); receiving.resolve(undefined) })
    })
    const controller = new AbortController()
    const request = postBuffer(url, { signal: controller.signal })
    const rejection = expect(request).rejects.toThrow('cancel body')
    await receiving.promise
    controller.abort(new Error('cancel body'))
    await rejection
    await expect(postBuffer(url, { signal: AbortSignal.abort(new Error('before dispatch')) })).rejects.toThrow('before dispatch')
    expect(requests).toBe(1)
  })

  it.each([undefined, 'invalid', 'Thu, 01 Jan 1970 00:00:00 GMT'])('retries after an absent, invalid or past Retry-After: %s', async (retryAfter) => {
    let requests = 0
    const url = await collector((req, res) => {
      requests++
      req.resume()
      req.on('end', () => {
        if (requests === 1) res.writeHead(503, retryAfter === undefined ? {} : { 'retry-after': retryAfter }).end()
        else res.end('{}')
      })
    })
    expect((await postBuffer(url, { retry: { limit: 1, backoffLimitMs: 1 } })).statusCode).toBe(200)
    expect(requests).toBe(2)
  })

  it('uses a future Retry-After date and preserves cancellation with a non-Error reason', async () => {
    const retryAt = new Date(Date.now() + 60_000).toUTCString()
    const url = await collector((req, res) => {
      req.resume()
      req.on('end', () => { res.writeHead(503, { 'retry-after': retryAt }).end() })
    })
    const controller = new AbortController()
    const request = postBuffer(url, { signal: controller.signal, retry: { limit: 1, backoffLimitMs: 1 } })
    const rejection = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      const calls = vi.mocked(wait).mock.calls.filter(call => call[2]?.signal === controller.signal)
      expect(calls).toHaveLength(1)
      expect(calls.at(0)?.[0]).toBeGreaterThan(50_000)
    })
    controller.abort('cancelled')
    await rejection
  })

  it('rejects unsupported protocols without opening a request', async () => {
    await expect(postBuffer('file:///tmp/export')).rejects.toThrow('Unsupported protocol')
  })
})
