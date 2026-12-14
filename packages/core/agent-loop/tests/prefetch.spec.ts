import { setImmediate } from 'node:timers/promises'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { AttemptPrefetcher } from '../src/prefetch.ts'

describe('AttemptPrefetcher', () => {
  it('limits work to three concurrent warm-ups and ignores duplicate keys', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<undefined>())
    const warm = vi.fn((_signal: AbortSignal, index: number) => gates[index]!.promise)
    for (let i = 0; i < 4; i += 1) prefetcher.offer(ToolCallId(String(i)), signal => warm(signal, i))
    prefetcher.offer(ToolCallId('0'), signal => warm(signal, 0))
    await setImmediate()
    expect(warm).toHaveBeenCalledTimes(3)
    gates[0]!.resolve(undefined)
    await setImmediate()
    prefetcher.offer(ToolCallId('3'), signal => warm(signal, 3))
    await setImmediate()
    expect(warm).toHaveBeenCalledTimes(4)
    for (const gate of gates.slice(1)) gate.resolve(undefined)
    await prefetcher[Symbol.asyncDispose]()
  })

  it('aborts callbacks on disposal and contains warm-up failures', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const observed = Promise.withResolvers<undefined>()
    prefetcher.offer(ToolCallId('abort'), async (signal) => {
      signal.addEventListener('abort', () => observed.resolve(undefined), { once: true })
      await observed.promise
    })
    prefetcher.offer(ToolCallId('failure'), async () => { throw new Error('warm-up failed') })
    await setImmediate()
    await prefetcher[Symbol.asyncDispose]()
    await observed.promise
    expect(prefetcher.signal.aborted).toBe(true)
  })

  it('follows the parent turn signal', async () => {
    const parent = new AbortController()
    const prefetcher = new AttemptPrefetcher(parent.signal)
    parent.abort()
    expect(prefetcher.signal.aborted).toBe(true)
    prefetcher.offer(ToolCallId('late'), vi.fn(async () => undefined))
  })

  it('cancels a queued warm-up before its callback starts', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const warm = vi.fn(async () => undefined)
    prefetcher.offer(ToolCallId('queued'), warm)
    await prefetcher[Symbol.asyncDispose]()
    expect(warm).not.toHaveBeenCalled()
  })

  it('joins a started warm-up before finishing disposal', async () => {
    const prefetcher = new AttemptPrefetcher(new AbortController().signal)
    const started = Promise.withResolvers<undefined>()
    const aborted = Promise.withResolvers<undefined>()
    const finished = Promise.withResolvers<undefined>()
    prefetcher.offer(ToolCallId('working'), async (signal) => {
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      started.resolve(undefined)
      await finished.promise
    })
    await started.promise
    const settled = vi.fn()
    const disposing = prefetcher[Symbol.asyncDispose]().then(settled)
    try {
      await aborted.promise
      expect(settled).not.toHaveBeenCalled()
    } finally {
      finished.resolve(undefined)
      await disposing
    }
    expect(settled).toHaveBeenCalledOnce()
  })

  it('never schedules work for a turn that was already cancelled', async () => {
    await using prefetcher = new AttemptPrefetcher(AbortSignal.abort())
    const warm = vi.fn(async () => undefined)
    prefetcher.offer(ToolCallId('stopped'), warm)
    expect(prefetcher.signal.aborted).toBe(true)
    expect(warm).not.toHaveBeenCalled()
  })
})
