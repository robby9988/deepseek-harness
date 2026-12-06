/** Batch-owned read acquisition identity, cancellation, and settlement. */
import { describe, expect, it, vi } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { ToolReadSingleflight } from '../src/singleflight.ts'

const signal = new AbortController().signal
const scope = {}

describe('ToolReadSingleflight', () => {
  it('shares overlapping acquisitions with equal reordered JSON arguments', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const completion = Promise.withResolvers<JsonValue>()
    const run = vi.fn(() => completion.promise)
    const first = reads.join(tool, scope, { a: [null, true, 1, 'x'], b: { x: 1, y: 2 } }, 'scope', signal, run)
    const second = reads.join(tool, scope, { b: { y: 2, x: 1 }, a: [null, true, 1, 'x'] }, 'scope', signal, run)
    expect(first.hit).toBe(false)
    expect(second.hit).toBe(true)
    expect(run).toHaveBeenCalledOnce()
    completion.resolve({ answer: 'shared' })
    expect(await first.value).toEqual({ answer: 'shared' })
    expect(await second.value).toEqual({ answer: 'shared' })
  })

  it.each([
    [{}, []],
    [{ a: 1 }, { a: '1' }],
    [{ a: [1, 2] }, { a: [2, 1] }],
    [{ a: false }, { a: null }],
    [{ 'a,b': 1 }, { a: 1, b: 1 }],
    [{ a: {} }, { a: [] }],
  ] satisfies [JsonValue, JsonValue][])('distinguishes argument values %j and %j', async (left, right) => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const completion = Promise.withResolvers<JsonValue>()
    const run = vi.fn(() => completion.promise)
    const first = reads.join(tool, scope, left, 'scope', signal, run)
    const second = reads.join(tool, scope, right, 'scope', signal, run)
    expect(second.hit).toBe(false)
    expect(run).toHaveBeenCalledTimes(2)
    completion.resolve(null)
    await Promise.all([first.value, second.value])
  })

  it('distinguishes exact definitions, prepared scopes, and batch owners', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const completion = Promise.withResolvers<JsonValue>()
    const run = vi.fn(() => completion.promise)
    const joined = [
      reads.join(tool, scope, {}, 'cwd-a', signal, run),
      reads.join({}, scope, {}, 'cwd-a', signal, run),
      reads.join(tool, scope, {}, 'cwd-b', signal, run),
      reads.join(tool, {}, {}, 'cwd-a', signal, run),
      new ToolReadSingleflight().join(tool, scope, {}, 'cwd-a', signal, run),
    ]
    expect(joined.map(item => item.hit)).toEqual([false, false, false, false, false])
    expect(run).toHaveBeenCalledTimes(5)
    completion.resolve(null)
    await Promise.all(joined.map(item => item.value))
  })

  it('keeps prepared keys separate from serialized argument delimiters', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const completion = Promise.withResolvers<JsonValue>()
    const run = vi.fn(() => completion.promise)
    const first = reads.join(tool, scope, 'a:b', 'c', signal, run)
    const second = reads.join(tool, scope, 'b', 'c:a', signal, run)
    const third = reads.join(tool, scope, 'a:b', 'c"\n:', signal, run)
    expect([first.hit, second.hit, third.hit]).toEqual([false, false, false])
    completion.resolve(null)
    await Promise.all([first.value, second.value, third.value])
  })

  it('handles deep admitted arguments without recursive serialization', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    let args: JsonValue = 'leaf'
    for (let depth = 0; depth < 20_000; depth += 1) args = [args]
    const completion = Promise.withResolvers<JsonValue>()
    const first = reads.join(tool, scope, args, 'scope', signal, () => completion.promise)
    const second = reads.join(tool, scope, args, 'scope', signal, async () => 'not used')
    expect(second.hit).toBe(true)
    completion.resolve('done')
    expect(await first.value).toBe('done')
    expect(await second.value).toBe('done')
  })

  it('does not retain successful or failed results for later calls', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const first = reads.join(tool, scope, {}, 'scope', signal, async () => 'first')
    expect(await first.value).toBe('first')
    const second = reads.join(tool, scope, {}, 'scope', signal, async () => { throw new Error('failed') })
    expect(second.hit).toBe(false)
    await expect(second.value).rejects.toThrow('failed')
    const third = reads.join(tool, scope, {}, 'scope', signal, async () => 'third')
    expect(third.hit).toBe(false)
    expect(await third.value).toBe('third')
  })

  it('shares a failure without retaining it after acquisition settles', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const completion = Promise.withResolvers<JsonValue>()
    const first = reads.join(tool, scope, {}, 'scope', signal, () => completion.promise)
    const second = reads.join(tool, scope, {}, 'scope', signal, async () => 'unused')
    const settled = Promise.allSettled([first.value, second.value])
    const error = new Error('provider failure')
    completion.reject(error)
    expect(await settled).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }])
  })

  it('rejects pre-cancelled participation before starting or joining work', async () => {
    const reads = new ToolReadSingleflight()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    controller.abort(reason)
    const run = vi.fn(async () => null)
    expect(() => reads.join({}, scope, {}, 'scope', controller.signal, run)).toThrow(reason)
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps acquisition alive for other participants and drains a cancelled caller', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const firstController = new AbortController()
    const secondController = new AbortController()
    const completion = Promise.withResolvers<JsonValue>()
    let acquisitionSignal!: AbortSignal
    const first = reads.join(tool, scope, {}, 'scope', firstController.signal, (shared) => {
      acquisitionSignal = shared
      return completion.promise
    })
    const second = reads.join(tool, scope, {}, 'scope', secondController.signal, async () => 'unused')
    const settled = vi.fn()
    void first.value.then(settled)
    firstController.abort(new Error('first caller cancelled'))
    await Promise.resolve()
    expect(acquisitionSignal.aborted).toBe(false)
    expect(settled).not.toHaveBeenCalled()
    completion.resolve('acquired')
    expect(await first.value).toBe('acquired')
    expect(await second.value).toBe('acquired')
  })

  it('aborts only after the final participant cancels, and still drains work', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const firstController = new AbortController()
    const secondController = new AbortController()
    const completion = Promise.withResolvers<JsonValue>()
    let acquisitionSignal!: AbortSignal
    const first = reads.join(tool, scope, {}, 'scope', firstController.signal, (shared) => {
      acquisitionSignal = shared
      return completion.promise
    })
    const second = reads.join(tool, scope, {}, 'scope', secondController.signal, async () => 'unused')
    const settled = vi.fn()
    void first.value.then(settled)
    firstController.abort()
    const reason = new Error('last caller cancelled')
    secondController.abort(reason)
    await Promise.resolve()
    expect(acquisitionSignal.reason).toBe(reason)
    expect(settled).not.toHaveBeenCalled()
    completion.resolve('drained')
    await Promise.all([first.value, second.value])
  })

  it('does not join cancelling work or remove its replacement when old work drains', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const controller = new AbortController()
    const old = Promise.withResolvers<JsonValue>()
    const fresh = Promise.withResolvers<JsonValue>()
    const first = reads.join(tool, scope, {}, 'scope', controller.signal, () => old.promise)
    controller.abort()
    const second = reads.join(tool, scope, {}, 'scope', signal, () => fresh.promise)
    expect(second.hit).toBe(false)
    old.resolve('old')
    await first.value
    const third = reads.join(tool, scope, {}, 'scope', signal, async () => 'unused')
    expect(third.hit).toBe(true)
    fresh.resolve('fresh')
    expect(await second.value).toBe('fresh')
    expect(await third.value).toBe('fresh')
  })

  it('does not remove a replacement when a settled acquisition caller cancels before delivery', async () => {
    const reads = new ToolReadSingleflight()
    const tool = {}
    const controller = new AbortController()
    const fresh = Promise.withResolvers<JsonValue>()
    const first = reads.join(tool, scope, {}, 'scope', controller.signal, async () => 'old')
    // Acquisition has settled and left the map; its callers still await delivery.
    await Promise.resolve()
    const second = reads.join(tool, scope, {}, 'scope', signal, () => fresh.promise)
    expect(second.hit).toBe(false)
    controller.abort()
    const third = reads.join(tool, scope, {}, 'scope', signal, async () => 'unused')
    expect(third.hit).toBe(true)
    fresh.resolve('fresh')
    expect(await first.value).toBe('old')
    expect(await second.value).toBe('fresh')
    expect(await third.value).toBe('fresh')
  })

  it.each([false, true])('removes cancellation listeners after settlement (failed=%s)', async (failed) => {
    const reads = new ToolReadSingleflight()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const participation = reads.join({}, scope, {}, 'scope', controller.signal, async () => {
      if (failed) throw new Error('failed')
      return null
    })
    await Promise.allSettled([participation.value])
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    remove.mockRestore()
  })
})
