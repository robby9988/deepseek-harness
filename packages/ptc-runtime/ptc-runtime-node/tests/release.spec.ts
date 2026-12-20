import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PtcRunRequest } from '@deepseek-ai/dsh-ptc-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { describe, expect, it, vi } from 'vitest'
import type { Config } from '../src/index.ts'
import { fakeChild } from './fake-child.ts'
import { mountRuntime } from './setup.ts'

const retainedModes = [
  { executionMode: 'persistent-in-memory', replScoped: false },
  { executionMode: 'persistent-in-memory', replScoped: true },
  { executionMode: 'vm-script', scriptPersistence: true },
] as const satisfies Config[]

async function mount(config: Config) {
  const ctx = new Context()
  const { runtime } = await mountRuntime(ctx, config)
  const owner = {}
  const request: PtcRunRequest = { program: '1', bindings: [], stateOwner: owner }
  return { ctx, runtime, owner, request, ...fakeChild(ctx, runtime, request) }
}

describe.each(retainedModes)('owner release with %j', (config) => {
  it('cancels an admitted first run before executable lookup', async () => {
    const h = await mount(config)
    h.onBoot(() => { h.complete({}) })
    const pending = h.start()
    const released = h.runtime.release(h.owner)
    const [result] = await Promise.all([pending, released])
    expect(result.error?.kind).toBe('abort')
    expect(h.resolveExecutable).not.toHaveBeenCalled()
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('cancels an admitted reuse while its retained process is being released', async () => {
    const h = await mount(config)
    h.onBoot(() => { h.complete({}) })
    await h.start()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const proceed = Promise.withResolvers<boolean>()
    h.waitForExit.mockImplementation(() => { entered.resolve(); return proceed.promise })
    const pending = h.runtime.run(h.runtime.resolve(h.request))
    const result = pending.then(value => ({ value }), (error: unknown) => ({ error }))
    const closing = h.runtime.release(h.owner)
    try {
      await entered.promise
      proceed.resolve(true)
      await closing
      expect(await result).toMatchObject({ value: { error: { kind: 'abort' } } })
      expect(h.resolveExecutable).toHaveBeenCalledOnce()
      expect(h.spawn).toHaveBeenCalledOnce()
    } finally {
      proceed.resolve(true)
      await Promise.allSettled([pending, closing])
    }
  })

  it('drains an admitted run waiting for earlier policy cleanup', async () => {
    const h = await mount(config)
    const session = h.ctx.sessions.create(brandString<SessionId>('release-pending-policy'))
    h.onBoot(() => { h.complete({}) })
    await h.start({ ...h.request, stateOwner: {}, sandboxPolicy: h.ctx.sandboxPolicy.resolve({ session }) })
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const proceed = Promise.withResolvers<boolean>()
    h.waitForExit.mockImplementation(() => { entered.resolve(); return proceed.promise })
    setSandboxMode(session, 'read-only')
    await entered.promise
    const spec = h.runtime.resolve({ ...h.request, sandboxPolicy: h.ctx.sandboxPolicy.resolve({ session }) })
    const settled: string[] = []
    const pending = h.runtime.run(spec).then((result) => { settled.push('run'); return result })
    let released = false
    const closing = h.runtime.release(h.owner).then(() => { released = true; settled.push('release') })
    try {
      await expect(h.runtime.run(spec)).rejects.toMatchObject({ name: 'PtcRuntimeError', code: 'PTC_RUNTIME_CONFLICT' })
      expect(released).toBe(false)
      expect(h.spawn).toHaveBeenCalledOnce()
      proceed.resolve(true)
      const [result] = await Promise.all([pending, closing])
      expect(result.error?.kind).toBe('abort')
      expect(settled).toEqual(['run', 'release'])
      expect(h.resolveExecutable).toHaveBeenCalledOnce()
      expect(h.spawn).toHaveBeenCalledOnce()
    } finally {
      proceed.resolve(true)
      await Promise.allSettled([pending, closing])
    }
  })

  it('leaves another owner admitted while releasing a pending first run', async () => {
    const h = await mount(config)
    h.onBoot(() => { h.complete({}) })
    const pending = h.runtime.run(h.runtime.resolve(h.request))
    const other = h.start({ ...h.request, stateOwner: {} })
    const closing = h.runtime.release(h.owner)
    const [released, unaffected] = await Promise.all([pending, other, closing])
    expect(released.error?.kind).toBe('abort')
    expect(unaffected.error).toBeUndefined()
    expect(h.resolveExecutable).toHaveBeenCalledOnce()
    expect(h.spawn).toHaveBeenCalledOnce()
    expect(h.terminate).not.toHaveBeenCalled()
  })

  it.each(['lookup', 'confinement'] as const)('awaits concurrent releases during %s and allows later reuse', async (phase) => {
    const h = await mount(config)
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const proceed: PromiseWithResolvers<void> = Promise.withResolvers()
    if (phase === 'lookup') {
      h.resolveExecutable.mockImplementation(async () => {
        entered.resolve()
        await proceed.promise
        return process.execPath
      })
    } else {
      vi.spyOn(h.ctx.sandbox, 'confine').mockImplementation(async (argv) => {
        entered.resolve()
        await proceed.promise
        return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
      })
    }
    const request = phase === 'lookup' ? h.request : {
      ...h.request, sandboxPolicy: { mode: 'read-only' as const, workspaceRoot: process.cwd() },
    }
    const pending = h.runtime.run(h.runtime.resolve(request))
    let closing: Promise<void> | undefined
    try {
      await entered.promise
      let released = false
      closing = Promise.all([h.runtime.release(h.owner), h.runtime.release(h.owner)])
        .then(() => { released = true })
      await expect(h.runtime.run(h.runtime.resolve(request)))
        .rejects.toMatchObject({ name: 'PtcRuntimeError', code: 'PTC_RUNTIME_CONFLICT' })
      expect(released).toBe(false)
      proceed.resolve()
      expect((await pending).error?.kind).toBe('abort')
      await closing
      expect(h.spawn).not.toHaveBeenCalled()
      expect(h.resolveExecutable).toHaveBeenCalledOnce()
      h.onBoot(() => { h.complete({}) })
      expect((await h.start(request)).error).toBeUndefined()
      expect(h.resolveExecutable).toHaveBeenCalledTimes(2)
      expect(h.spawn).toHaveBeenCalledOnce()
    } finally {
      proceed.resolve()
      await pending
      await closing
    }
  })

  it('shares cleanup failure and permits an explicit release retry', async () => {
    const h = await mount(config)
    h.onBoot(() => { h.complete({}) })
    await h.start()
    const failure = new Error('release cleanup failed')
    h.waitForExit.mockRejectedValue(failure)
    const results = await Promise.allSettled([h.runtime.release(h.owner), h.runtime.release(h.owner)])
    expect(results).toEqual([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: failure }])
    expect(h.waitForExit).toHaveBeenCalledOnce()
    await expect(h.runtime.run(h.runtime.resolve(h.request)))
      .rejects.toMatchObject({ name: 'PtcRuntimeError', code: 'PTC_RUNTIME_UNAVAILABLE' })
    h.waitForExit.mockResolvedValue(true)
    await Promise.all([h.runtime.release(h.owner), h.runtime.release(h.owner)])
    expect(h.waitForExit).toHaveBeenCalledTimes(2)
    expect(h.spawn).toHaveBeenCalledOnce()
  })
})

it.each<Config>([{ executionMode: 'per-call' }, { executionMode: 'vm-script' }])(
  'ignores stateOwner release in temporary execution with %j', async (config) => {
    const h = await mount(config)
    h.onBoot(() => { h.complete({}) })
    const pending = h.start()
    await h.runtime.release(h.owner)
    expect((await pending).error).toBeUndefined()
    expect(h.spawn).toHaveBeenCalledOnce()
    expect(h.waitForExit).toHaveBeenCalledOnce()
  },
)
