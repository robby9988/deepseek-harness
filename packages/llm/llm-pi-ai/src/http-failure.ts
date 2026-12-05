/** Preserve HTTP failure metadata before pi-ai reduces SDK errors to text. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmFailure, ProviderRequestId } from '@deepseek-ai/dsh-llm'
import type { Api, FetchFunction } from '@earendil-works/pi-ai'

/** Metadata from the failed HTTP response for one pi-ai stream invocation. */
export interface PiAiHttpFailure extends Pick<LlmFailure, 'requestId' | 'providerRetryAfterMs'> {
  /** Actual HTTP response status, independent of the rendered error body. */
  readonly status: number
}

/** Request-local transport observation; unsupported APIs keep their native transport. */
export interface PiAiHttpCapture {
  /** Fetch override only for APIs that support injection in the pinned pi-ai release. */
  readonly fetch?: FetchFunction
  /**
   * Read metadata after pi-ai has received a failed HTTP response.
   * @returns the latest failure, or undefined before a response, after success, or without fetch support.
   */
  failure(): PiAiHttpFailure | undefined
}

// Google rejects custom fetch; Bedrock and WebSocket transports do not use it.
const FETCH_APIS: ReadonlySet<Api> = new Set([
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'mistral-conversations',
  'pi-messages',
])

/**
 * Observe failed responses without reading bodies or changing request, auth, or retry options.
 * @param api - the resolved model's pi-ai API.
 * @param fetch - the current HTTP transport, including any installed proxy handling.
 * @returns an optional fetch override and a reader owned by this stream invocation.
 */
export function capturePiAiHttpFailure(api: Api, fetch: FetchFunction = globalThis.fetch): PiAiHttpCapture {
  let failure: PiAiHttpFailure | undefined
  const read = (): PiAiHttpFailure | undefined => failure
  if (!FETCH_APIS.has(api)) return { failure: read }
  return {
    failure: read,
    fetch: async (input, init) => {
      // A subsequent request can fail before receiving headers; it must not inherit an earlier response.
      failure = undefined
      const response = await fetch(input, init)
      if (response.status >= 400) {
        const requestId = ['request-id', 'x-request-id', 'x-deepseek-request-id']
          .map(header => response.headers.get(header)?.trim()).find(value => value !== undefined && value.length > 0)
        const retryAfter = response.headers.get('retry-after')
        const delay = retryAfter === null ? NaN : /^\d+(?:\.\d+)?$/u.test(retryAfter)
          ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()
        failure = {
          status: response.status,
          ...requestId === undefined ? {} : { requestId: brandString<ProviderRequestId>(requestId) },
          ...Number.isFinite(delay) && delay > 0 ? { providerRetryAfterMs: delay } : {},
        }
      }
      return response
    },
  }
}
