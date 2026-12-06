import { describe, expect, it, vi } from 'vitest'
import { AttemptPrefetcher } from '../src/prefetch.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('AttemptPrefetcher', () => {
  it('limits work to three concurrent warm-ups and ignores duplicate keys', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const gates = Array.from({ length: 4 }, () => deferred<void>())
    const warm = vi.fn((_signal: AbortSignal, index: number) => gates[index]!.promise)
    for (let i = 0; i < 4; i += 1) prefetcher.offer(String(i), signal => warm(signal, i))
    prefetcher.offer('0', signal => warm(signal, 0))
    await flush()
    expect(warm).toHaveBeenCalledTimes(3)
    gates[0]!.resolve()
    await flush()
    prefetcher.offer('3', signal => warm(signal, 3))
    await flush()
    expect(warm).toHaveBeenCalledTimes(4)
    gates[1]!.resolve(); gates[2]!.resolve(); gates[3]!.resolve()
    prefetcher.dispose()
  })

  it('aborts callbacks on disposal and contains warm-up failures', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const observed = deferred<void>()
    prefetcher.offer('abort', async signal => {
      signal.addEventListener('abort', () => observed.resolve(), { once: true })
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    prefetcher.offer('failure', async () => { throw new Error('warm-up failed') })
    await flush()
    prefetcher.dispose()
    await observed.promise
    expect(prefetcher.signal.aborted).toBe(true)
  })

  it('follows the parent turn signal', async () => {
    const parent = new AbortController()
    const prefetcher = new AttemptPrefetcher(parent.signal)
    parent.abort()
    expect(prefetcher.signal.aborted).toBe(true)
    prefetcher.offer('late', vi.fn(async () => undefined))
  })
})
