import { afterEach, expect, it, vi } from 'vitest'
import { parseHttpUrl, readJson, readUrl } from '../src/http.ts'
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
