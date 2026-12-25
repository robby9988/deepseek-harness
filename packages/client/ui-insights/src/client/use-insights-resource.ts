/** Session-addressed Remote loading with cancellation and data-preserving retries. */

import { useCallback, useEffect, useState } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Failure category shown by an Insights sub-view. */
export type InsightsResourceError = 'error' | 'unavailable'

/** Current state of one Session-addressed Insights resource. */
export interface InsightsResource<T> {
  /** Latest successful value for the requested Session, retained after a refresh failure. */
  readonly data: T | null
  /** Latest failure, or null while loading and after success. */
  readonly error: InsightsResourceError | null
  /** Whether an initial load or refresh is in flight. */
  readonly loading: boolean
  /** Start a new request and cancel the previous one. */
  readonly refresh: () => void
}

/**
 * Unwrap one Typert RemoteResult, preserving its failure code on the rejected Error.
 * @param call - pending Remote method promise.
 * @returns resolved payload value.
 */
export async function unwrapRemoteResult<T>(call: Promise<RemoteResult<T>>): Promise<T> {
  const result = await call
  if (result.ok) return result.value
  return Promise.reject(Object.assign(new Error(result.error.message), { code: result.error.code }))
}

function isUnavailable(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && (error.code === 'insights/unavailable' || error.code === 'insights/sqlite-disabled')
}

/**
 * Load one Remote resource for a Session, aborting obsolete requests.
 * @param sessionId - Session addressed by the request.
 * @param load - Remote callback, or undefined when the service is absent.
 * @returns latest data, loading and error state, and a refresh action.
 */
export function useInsightsResource<T>(
  sessionId: SessionId,
  load: ((sessionId: SessionId, signal: AbortSignal) => Promise<T>) | undefined,
): InsightsResource<T> {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ readonly sessionId: SessionId; readonly value: T } | null>(null)
  const [error, setError] = useState<InsightsResourceError | null>(load === undefined ? 'unavailable' : null)
  const [loading, setLoading] = useState(load !== undefined)
  const refresh = useCallback(() => { setRevision(value => value + 1) }, [])

  useEffect(() => {
    if (load === undefined) {
      setResult(null)
      setError('unavailable')
      setLoading(false)
      return undefined
    }
    const controller = new AbortController()
    setError(null)
    setLoading(true)
    load(sessionId, controller.signal).then((value) => {
      if (controller.signal.aborted) return
      setResult({ sessionId, value })
      setLoading(false)
    }, (reason: unknown) => {
      if (controller.signal.aborted) return
      setError(isUnavailable(reason) ? 'unavailable' : 'error')
      setLoading(false)
    })
    return () => { controller.abort() }
  }, [load, revision, sessionId])

  return {
    data: result?.sessionId === sessionId ? result.value : null,
    error,
    loading,
    refresh,
  }
}
