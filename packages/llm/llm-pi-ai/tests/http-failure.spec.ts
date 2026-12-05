import { afterEach, describe, expect, it, vi } from 'vitest'
import { capturePiAiHttpFailure } from '../src/http-failure.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('pi-ai HTTP failure capture', () => {
  it.each([
    'anthropic-messages', 'openai-completions', 'openai-responses', 'azure-openai-responses',
    'openai-codex-responses', 'mistral-conversations', 'pi-messages',
  ])('observes the supported %s transport without consuming the response', async (api) => {
    const response = new Response('provider failure', {
      status: 503, headers: { 'request-id': 'request-503', 'retry-after': '1.5' },
    })
    const transport = vi.fn<typeof fetch>().mockResolvedValue(response)
    const capture = capturePiAiHttpFailure(api, transport)
    expect(capture.failure()).toBeUndefined()
    const request = new Request('http://localhost/inference', { method: 'POST', body: 'request body' })
    const init = { signal: new AbortController().signal }
    const observed = await capture.fetch!(request, init)

    expect(transport).toHaveBeenCalledExactlyOnceWith(request, init)
    expect(observed).toBe(response)
    expect(observed.bodyUsed).toBe(false)
    expect(await observed.text()).toBe('provider failure')
    expect(capture.failure()).toEqual({ status: 503, requestId: 'request-503', providerRetryAfterMs: 1500 })
  })

  it.each(['google-generative-ai', 'google-vertex', 'bedrock-converse-stream', 'future-api'])(
    'leaves the unsupported %s transport unchanged', (api) => {
      const transport = vi.fn<typeof fetch>()
      const capture = capturePiAiHttpFailure(api, transport)
      expect(capture.fetch).toBeUndefined()
      expect(capture.failure()).toBeUndefined()
      expect(transport).not.toHaveBeenCalled()
    },
  )

  it.each([
    [{ 'request-id': 'primary', 'x-request-id': 'secondary' }, 'primary'],
    [{ 'request-id': '', 'x-request-id': 'secondary' }, 'secondary'],
    [{ 'request-id': '  ', 'x-request-id': 'secondary' }, 'secondary'],
    [{ 'x-request-id': '', 'x-deepseek-request-id': 'deepseek' }, 'deepseek'],
    [{ 'x-deepseek-request-id': 'deepseek' }, 'deepseek'],
    [{ 'request-id': '' }, undefined],
    [{}, undefined],
  ] as const)('keeps the first nonempty request identifier: %j', async (headers, requestId) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500, headers }))
    const capture = capturePiAiHttpFailure('openai-responses', transport)
    await capture.fetch!('http://localhost/inference')
    expect(capture.failure()).toEqual({ status: 500, ...requestId === undefined ? {} : { requestId } })
  })

  it.each([
    ['2', 2000],
    ['0.25', 250],
    ['Sat, 05 Dec 2026 00:00:03 GMT', 3000],
    ['Sat, 05 Dec 2026 00:00:00 GMT', undefined],
    ['Fri, 04 Dec 2026 23:59:59 GMT', undefined],
    ['0', undefined],
    ['-1', undefined],
    ['Infinity', undefined],
    ['not a delay', undefined],
  ] as const)('normalizes Retry-After %s to %s milliseconds', async (retryAfter, delay) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-05T00:00:00Z'))
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 429, headers: { 'retry-after': retryAfter },
    }))
    const capture = capturePiAiHttpFailure('anthropic-messages', transport)
    await capture.fetch!('http://localhost/inference')
    expect(capture.failure()).toEqual({ status: 429, ...delay === undefined ? {} : { providerRetryAfterMs: delay } })
  })

  it('clears a previous failure before another request, including a transport rejection', async () => {
    const networkError = new TypeError('fetch failed')
    const waiting = Promise.withResolvers<Response>()
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockImplementationOnce(() => waiting.promise)
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockRejectedValueOnce(networkError)
    const capture = capturePiAiHttpFailure('openai-completions', transport)
    await capture.fetch!('http://localhost/inference')
    expect(capture.failure()).toEqual({ status: 500 })
    const success = capture.fetch!('http://localhost/inference')
    expect(capture.failure()).toBeUndefined()
    waiting.resolve(new Response('successful stream'))
    await success
    expect(capture.failure()).toBeUndefined()
    await capture.fetch!('http://localhost/inference')
    await expect(capture.fetch!('http://localhost/inference')).rejects.toBe(networkError)
    expect(capture.failure()).toBeUndefined()
  })

  it('keeps overlapping stream invocations independent', async () => {
    const firstResponse = Promise.withResolvers<Response>()
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(() => firstResponse.promise)
      .mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'request-id': 'second' } }))
    const first = capturePiAiHttpFailure('openai-completions', transport)
    const second = capturePiAiHttpFailure('openai-completions', transport)
    const pending = first.fetch!('http://localhost/inference')
    await second.fetch!('http://localhost/inference')
    expect(first.failure()).toBeUndefined()
    expect(second.failure()).toEqual({ status: 401, requestId: 'second' })
    firstResponse.resolve(new Response(null, { status: 500, headers: { 'request-id': 'first' } }))
    await pending
    expect(first.failure()).toEqual({ status: 500, requestId: 'first' })
    expect(second.failure()).toEqual({ status: 401, requestId: 'second' })
  })
})
