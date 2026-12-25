import { afterEach, expect, it, vi } from 'vitest'
import { assertSafeRemoteUrl, isPrivateOrReservedHost, parseHttpUrl, readJson, readUrl } from '../src/http.ts'
import { json, serve } from './support.ts'

const URL_A = 'https://source.example/index.json'
const LIMITS = { timeoutMs: 5_000, maxBytes: 64, blockedHosts: ['blocked.example'] }
const SIGNAL = new AbortController().signal

afterEach(() => {
  vi.unstubAllGlobals()
})

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(() => {
    throw new Error('expected a failure')
  }, (error: unknown) => error)
}

it.each([
  ['http://a.example/x', true],
  ['https://a.example/x', true],
  ['/relative', false],
  ['ftp://a.example/x', false],
  ['not a url', false],
])('parses %s as an http(s) URL: %s', (address, expected) => {
  expect(parseHttpUrl(address) !== null).toBe(expected)
})

it('refuses a blocked host before it requests', async () => {
  const fetch = serve(() => {
    throw new Error('no request may be made')
  })
  const error = await failure(readUrl('https://blocked.example/x', LIMITS, SIGNAL))
  expect(error).toMatchObject({
    code: 'skill-market/blocked-host',
    details: { url: 'https://blocked.example/x', host: 'blocked.example' },
  })
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['an Error', new Error('offline'), 'offline'],
  ['a string', 'torn', 'torn'],
])('reports a network failure that is %s', async (_case, thrown, reason) => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw thrown }))
  const error = await failure(readUrl(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/fetch-failed', details: { url: URL_A, reason } })
})

it.each([
  ['with a body', () => new Response('missing', { status: 404 }), 'HTTP 404'],
  ['without a body', () => new Response(null, { status: 500 }), 'HTTP 500'],
])('reports a non-2xx status %s', async (_case, respond, reason) => {
  serve(() => respond())
  const error = await failure(readUrl(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/fetch-failed', details: { url: URL_A, reason } })
})

it.each([
  ['with a body', () => new Response('x', { headers: { 'content-length': '65' } })],
  ['without a body', () => new Response(null, { headers: { 'content-length': '65' } })],
])('refuses a declared oversized body %s', async (_case, respond) => {
  serve(() => respond())
  const error = await failure(readUrl(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/too-large', details: { url: URL_A, limit: 64 } })
})

it('reads an empty body', async () => {
  serve(() => new Response(null))
  await expect(readUrl(URL_A, LIMITS, SIGNAL)).resolves.toEqual(new Uint8Array())
})

it('refuses a body that grows past the bound', async () => {
  serve(() => new Response('x'.repeat(128)))
  const error = await failure(readUrl(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/too-large', details: { url: URL_A, limit: 64 } })
})

it.each([
  ['an Error', new Error('reset'), 'reset'],
  ['a string', 'torn', 'torn'],
])('reports a body stream failure that is %s', async (_case, thrown, reason) => {
  serve(() => new Response(new ReadableStream({
    start(controller) {
      controller.error(thrown)
    },
  })))
  const error = await failure(readUrl(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/fetch-failed', details: { url: URL_A, reason } })
})

it('reads a body that arrives in several chunks', async () => {
  const encoder = new TextEncoder()
  serve(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"a":'))
      controller.enqueue(encoder.encode('1}'))
      controller.close()
    },
  })))
  const bytes = await readUrl(URL_A, LIMITS, SIGNAL)
  expect(new TextDecoder().decode(bytes)).toBe('{"a":1}')
})

it('reads one JSON document', async () => {
  serve(() => json({ skills: [] }))
  await expect(readJson(URL_A, LIMITS, SIGNAL)).resolves.toEqual({
    bytes: new TextEncoder().encode('{"skills":[]}'),
    value: { skills: [] },
  })
})

it('refuses a body that is not JSON', async () => {
  serve(() => new Response('{'))
  const error = await failure(readJson(URL_A, LIMITS, SIGNAL))
  expect(error).toMatchObject({ code: 'skill-market/invalid-index', details: { url: URL_A, reason: 'invalid-json' } })
})

it.each([
  ['localhost', true],
  ['api.localhost', true],
  ['metadata.google.internal', true],
  ['metadata.goog', true],
  ['127.0.0.1', true],
  ['10.0.0.1', true],
  ['172.16.0.1', true],
  ['192.168.1.1', true],
  ['169.254.169.254', true],
  ['0.0.0.0', true],
  ['100.64.0.1', true],
  ['[::1]', true],
  ['[::]', true],
  ['[fc00::1]', true],
  ['[fd12::1]', true],
  ['[fe80::1]', true],
  ['[ff02::1]', true],
  ['[::ffff:127.0.0.1]', true],
  ['[::ffff:7f00:1]', true],
  ['93.184.216.34', false],
  ['example.com', false],
  ['[2606:2800:220:1:248:1893:25c8:1946]', false],
])('classifies %s as private/reserved: %s', (host, expected) => {
  expect(isPrivateOrReservedHost(host)).toBe(expected)
})

it('refuses non-http(s) and private URLs by default, allowing private only when opted in', () => {
  expect(() => assertSafeRemoteUrl('file:///etc/passwd', LIMITS)).toThrow(/not an allowed skill host/)
  expect(() => assertSafeRemoteUrl('http://127.0.0.1:8080/x', LIMITS)).toThrow(/not an allowed skill host/)
  expect(assertSafeRemoteUrl('http://127.0.0.1:8080/x', { ...LIMITS, allowPrivateHosts: true }).hostname).toBe('127.0.0.1')
})

it('follows valid manual redirects and blocks redirects to blocked or private hosts', async () => {
  const fetch = serve((url) => {
    if (url === 'https://source.example/start') {
      return new Response(null, { status: 302, headers: { location: 'https://source.example/final' } })
    }
    if (url === 'https://source.example/final') return new Response('ok')
    if (url === 'https://source.example/to-blocked') {
      return new Response(null, { status: 302, headers: { location: 'https://blocked.example/secret' } })
    }
    if (url === 'https://source.example/to-ssrf') {
      return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
    }
    if (url === 'https://source.example/no-loc') {
      return new Response(null, { status: 302 })
    }
    if (url === 'https://source.example/bad-loc') {
      return new Response(null, { status: 302, headers: { location: 'http://[invalid' } })
    }
    if (url === 'https://source.example/loop') {
      return new Response(null, { status: 302, headers: { location: 'https://source.example/loop' } })
    }
    return undefined
  })

  expect(new TextDecoder().decode(await readUrl('https://source.example/start', LIMITS, SIGNAL))).toBe('ok')
  expect(fetch).toHaveBeenCalledWith('https://source.example/start', expect.objectContaining({ redirect: 'manual' }))

  await expect(failure(readUrl('https://source.example/to-blocked', LIMITS, SIGNAL))).resolves.toMatchObject({
    code: 'skill-market/blocked-host',
    details: { host: 'blocked.example' },
  })
  await expect(failure(readUrl('https://source.example/to-ssrf', LIMITS, SIGNAL))).resolves.toMatchObject({
    code: 'skill-market/blocked-host',
    details: { host: '169.254.169.254' },
  })
  await expect(failure(readUrl('https://source.example/no-loc', LIMITS, SIGNAL))).resolves.toMatchObject({
    code: 'skill-market/fetch-failed',
    details: { reason: 'redirect without Location' },
  })
  await expect(failure(readUrl('https://source.example/bad-loc', LIMITS, SIGNAL))).resolves.toMatchObject({
    code: 'skill-market/fetch-failed',
  })
  await expect(failure(readUrl('https://source.example/loop', { ...LIMITS, maxRedirects: 2 }, SIGNAL))).resolves.toMatchObject({
    code: 'skill-market/fetch-failed',
    details: { reason: 'too many redirects' },
  })
})
