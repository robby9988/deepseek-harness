/** Atomic resource grants, conflicting-waiter fairness, and queued cancellation. */
import { describe, expect, it, vi } from 'vitest'
import { ResourceLockManager } from '../src/resource-lock.ts'

const signal = new AbortController().signal

describe('ResourceLockManager', () => {
  it('allows readers of one resource and writers of distinct resources to overlap', async () => {
    const locks = new ResourceLockManager()
    const releases = await Promise.all([
      locks.acquire({ mode: 'read', keys: ['fs:a'] }, signal),
      locks.acquire({ mode: 'read', keys: ['fs:a'] }, signal),
      locks.acquire({ mode: 'write', keys: ['fs:b'] }, signal),
      locks.acquire({ mode: 'write', keys: ['service:github'] }, signal),
    ])
    for (const release of releases) release()
  })

  it('keeps a writer behind every active reader of its resource', async () => {
    const locks = new ResourceLockManager()
    const first = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const second = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const granted = vi.fn()
    const writer = locks.acquire({ mode: 'write', keys: ['a'] }, signal).then((release) => {
      granted()
      return release
    })
    first()
    const unrelated = await locks.acquire({ mode: 'write', keys: ['b'] }, signal)
    expect(granted).not.toHaveBeenCalled()
    second()
    const release = await writer
    expect(granted).toHaveBeenCalledOnce()
    release()
    unrelated()
  })

  it('keeps later readers and writers behind a queued writer of the same resource', async () => {
    const locks = new ResourceLockManager()
    const releaseFirst = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const order: string[] = []
    const writer = locks.acquire({ mode: 'write', keys: ['a'] }, signal).then((release) => {
      order.push('writer')
      return release
    })
    const reader = locks.acquire({ mode: 'read', keys: ['a'] }, signal).then((release) => {
      order.push('reader')
      return release
    })
    const secondWriter = locks.acquire({ mode: 'write', keys: ['a'] }, signal).then((release) => {
      order.push('second writer')
      return release
    })
    releaseFirst()
    const releaseWriter = await writer
    expect(order).toEqual(['writer'])
    releaseWriter()
    const releaseReader = await reader
    expect(order).toEqual(['writer', 'reader'])
    releaseReader()
    const releaseSecondWriter = await secondWriter
    expect(order).toEqual(['writer', 'reader', 'second writer'])
    releaseSecondWriter()
  })

  it('acquires multiple resources atomically without blocking unrelated work', async () => {
    const locks = new ResourceLockManager()
    const releaseA = await locks.acquire({ mode: 'write', keys: ['a'] }, signal)
    const order: string[] = []
    const pair = locks.acquire({ mode: 'write', keys: ['b', 'a', 'b'] }, signal).then((release) => {
      order.push('pair')
      return release
    })
    const laterB = locks.acquire({ mode: 'read', keys: ['b'] }, signal).then((release) => {
      order.push('b')
      return release
    })
    const releaseC = await locks.acquire({ mode: 'write', keys: ['c'] }, signal)
    expect(order).toEqual([])
    releaseA()
    const releasePair = await pair
    expect(order).toEqual(['pair'])
    releasePair()
    const releaseB = await laterB
    expect(order).toEqual(['pair', 'b'])
    releaseB()
    releaseC()
  })

  it('treats a wildcard writer as a barrier across resource names', async () => {
    const locks = new ResourceLockManager()
    const releaseA = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const order: string[] = []
    const wildcard = locks.acquire({ mode: 'write', keys: ['*'] }, signal).then((release) => {
      order.push('*')
      return release
    })
    const other = locks.acquire({ mode: 'read', keys: ['b'] }, signal).then((release) => {
      order.push('b')
      return release
    })
    releaseA()
    const releaseWildcard = await wildcard
    expect(order).toEqual(['*'])
    releaseWildcard()
    const releaseB = await other
    expect(order).toEqual(['*', 'b'])
    releaseB()
  })

  it('allows wildcard readers together and excludes a writer on any resource', async () => {
    const locks = new ResourceLockManager()
    const releaseWildcard = await locks.acquire({ mode: 'read', keys: ['*'] }, signal)
    const releaseReader = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const granted = vi.fn()
    const writer = locks.acquire({ mode: 'write', keys: ['b'] }, signal).then((release) => {
      granted()
      return release
    })
    releaseReader()
    expect(granted).not.toHaveBeenCalled()
    releaseWildcard()
    const releaseWriter = await writer
    expect(granted).toHaveBeenCalledOnce()
    releaseWriter()
  })

  it('treats an empty resource list as a global lease', async () => {
    const locks = new ResourceLockManager()
    const releaseGlobal = await locks.acquire({ mode: 'write', keys: [] }, signal)
    const granted = vi.fn()
    const reader = locks.acquire({ mode: 'read', keys: ['a'] }, signal).then((release) => {
      granted()
      return release
    })
    await Promise.resolve()
    expect(granted).not.toHaveBeenCalled()
    releaseGlobal()
    const releaseReader = await reader
    expect(granted).toHaveBeenCalledOnce()
    releaseReader()
  })

  it('rejects an already cancelled request with its original reason', async () => {
    const locks = new ResourceLockManager()
    const controller = new AbortController()
    const reason = new Error('cancelled before acquisition')
    controller.abort(reason)
    await expect(locks.acquire({ mode: 'write', keys: ['a'] }, controller.signal)).rejects.toBe(reason)
    const release = await locks.acquire({ mode: 'write', keys: ['a'] }, signal)
    release()
  })

  it('removes a cancelled queued writer and immediately admits a waiting reader', async () => {
    const locks = new ResourceLockManager()
    const releaseFirst = await locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    const controller = new AbortController()
    const reason = new Error('cancelled in queue')
    const writer = locks.acquire({ mode: 'write', keys: ['a'] }, controller.signal)
    const rejected = expect(writer).rejects.toBe(reason)
    const reader = locks.acquire({ mode: 'read', keys: ['a'] }, signal)
    controller.abort(reason)
    await rejected
    const releaseReader = await reader
    releaseFirst()
    releaseReader()
    const releaseWriter = await locks.acquire({ mode: 'write', keys: ['a'] }, signal)
    releaseWriter()
  })

  it('does not release active resources when their caller is cancelled', async () => {
    const locks = new ResourceLockManager()
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
    const releaseFirst = await locks.acquire({ mode: 'write', keys: ['a'] }, controller.signal)
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    const granted = vi.fn()
    const second = locks.acquire({ mode: 'write', keys: ['a'] }, signal).then((release) => {
      granted()
      return release
    })
    controller.abort()
    await Promise.resolve()
    expect(granted).not.toHaveBeenCalled()
    releaseFirst()
    const releaseSecond = await second
    releaseSecond()
  })

  it('copies the resource list and makes release idempotent', async () => {
    const locks = new ResourceLockManager()
    const keys = ['a']
    const releaseFirst = await locks.acquire({ mode: 'write', keys }, signal)
    keys[0] = 'b'
    const releaseB = await locks.acquire({ mode: 'write', keys: ['b'] }, signal)
    const second = locks.acquire({ mode: 'write', keys: ['a'] }, signal)
    releaseFirst()
    const releaseSecond = await second
    const granted = vi.fn()
    const third = locks.acquire({ mode: 'write', keys: ['a'] }, signal).then((release) => {
      granted()
      return release
    })
    releaseFirst()
    await Promise.resolve()
    expect(granted).not.toHaveBeenCalled()
    releaseSecond()
    const releaseThird = await third
    releaseThird()
    releaseB()
  })
})
