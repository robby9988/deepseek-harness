/** Composed effects finish every cleanup attempt before reporting failures. */
import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

function root() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

function barrier() {
  const gate = Promise.withResolvers<undefined>()
  onTestFinished(() => { gate.resolve(undefined) })
  return gate
}

function rollbackReports(ctx: Context) {
  return ctx.logger.buffer
    .filter(message => message.type === 'error')
    .map((message): unknown => message.args[0])
    .filter((error): error is AggregateError => error instanceof AggregateError)
}

function thrownBy(callback: () => unknown): unknown {
  try {
    callback()
  } catch (error) {
    return error
  }
  throw new Error('expected callback to throw')
}

describe('Cordis composed effect cleanup', () => {
  it('runs remaining synchronous cleanup in reverse order before rethrowing one failure', () => {
    const ctx = root()
    const failure = new Error('second cleanup failed')
    const order: number[] = []
    const dispose = ctx.effect(function* () {
      yield () => { order.push(1) }
      yield () => { order.push(2); throw failure }
      yield () => { order.push(3) }
    })

    expect(thrownBy(dispose)).toBe(failure)
    expect(order).toEqual([3, 2, 1])
    expect(dispose()).toBeUndefined()
    expect(order).toEqual([3, 2, 1])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it('retains all synchronous failures in cleanup order', () => {
    const ctx = root()
    const first = new Error('first cleanup failed')
    const second = new Error('second cleanup failed')
    const dispose = ctx.effect(function* () {
      yield () => { throw first }
      yield () => { throw second }
    })

    const error = thrownBy(dispose)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([second, first])
    expect(dispose()).toBeUndefined()
  })

  it.each(['sync', 'async'] as const)('waits for every asynchronous cleanup after a %s failure', async (kind) => {
    const ctx = root()
    const entered = barrier()
    const release = barrier()
    const first = new Error('early cleanup failure')
    const second = new Error('late cleanup failure')
    const order: string[] = []
    const dispose = ctx.effect(function* () {
      yield () => { order.push('last'); throw second }
      yield async () => {
        entered.resolve(undefined)
        await release.promise
        order.push('awaited')
      }
      yield kind === 'sync'
        ? () => { order.push('first'); throw first }
        : async () => { order.push('first'); throw first }
    })
    const disposing = Promise.resolve(undefined).then(dispose)
    const rejected = expect(disposing).rejects.toMatchObject({ errors: [first, second] })
    let settled = false
    void disposing.then(() => { settled = true }, () => { settled = true })

    await entered.promise
    expect(order).toEqual(['first'])
    expect(settled).toBe(false)
    expect(dispose()).toBeUndefined()
    expect(ctx.fiber.getEffects()).toHaveLength(1)
    release.resolve(undefined)
    await rejected
    expect(order).toEqual(['first', 'awaited', 'last'])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it('keeps a single asynchronous cleanup failure as the original object', async () => {
    const ctx = root()
    const failure = new Error('async cleanup failed')
    const cleanup = vi.fn()
    const dispose = ctx.effect(function* () {
      yield cleanup
      yield async () => { throw failure }
    })
    await expect(dispose()).rejects.toBe(failure)
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it.each([false, true])('joins a nested cleanup already started by its public disposer (awaited setup: %s)', async (awaited) => {
    const ctx = root()
    const entered = barrier()
    const release = barrier()
    const failure = new Error('nested cleanup failed')
    const last = vi.fn()
    const cleanup = async () => {
      entered.resolve(undefined)
      await release.promise
      throw failure
    }
    const child = awaited ? await ctx.effect(async () => cleanup) : ctx.effect(() => cleanup)
    const parent = ctx.effect(function* () {
      yield last
      yield child
    })
    const childResult = child().catch((error: unknown) => error)
    await entered.promise
    const parentResult = Promise.resolve(parent()).catch((error: unknown) => error)
    try {
      expect(last).not.toHaveBeenCalled()
      expect(child()).toBeUndefined()
    } finally {
      release.resolve(undefined)
      await Promise.all([childResult, parentResult])
    }
    expect(await childResult).toBe(failure)
    expect(await parentResult).toBe(failure)
    expect(last).toHaveBeenCalledOnce()
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it('makes owner unload join failed cleanup that a public caller already started', async () => {
    const ctx = root()
    const entered = barrier()
    const release = barrier()
    const failure = new Error('manual cleanup failed')
    const last = vi.fn()
    const dispose = ctx.effect(function* () {
      yield last
      yield async () => {
        entered.resolve(undefined)
        await release.promise
        throw failure
      }
    })
    const publicTask = dispose()
    const rejected = expect(publicTask).rejects.toBe(failure)
    await entered.promise
    let settled = false
    const unloading = ctx.fiber.dispose().then(() => { settled = true })
    expect(settled).toBe(false)
    release.resolve(undefined)
    await Promise.all([rejected, unloading])
    expect(last).toHaveBeenCalledOnce()
    expect(ctx.logger.buffer.some(message => message.args[0] === failure)).toBe(true)
  })

  it('preserves synchronous setup failure and associates all rollback failures', () => {
    const ctx = root()
    const setup = new Error('setup failed')
    const first = new Error('first rollback failed')
    const second = new Error('second rollback failed')
    const order: number[] = []

    expect(thrownBy(() => ctx.effect(function* () {
      yield () => { order.push(1); throw first }
      yield () => { order.push(2); throw second }
      throw setup
    }))).toBe(setup)
    expect(order).toEqual([2, 1])
    expect(rollbackReports(ctx)).toMatchObject([{ cause: setup, errors: [expect.objectContaining({ errors: [second, first] })] }])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it.each([false, true])('keeps asynchronous rollback owner-visible after synchronous setup failure (reentrant unload: %s)', async (reentrant) => {
    const ctx = root()
    const entered = barrier()
    const release = barrier()
    const setup = new Error('sync setup failed')
    const cleanup = new Error('async rollback failed')
    const last = vi.fn()
    let unloading: Promise<void> | undefined
    expect(thrownBy(() => ctx.effect(function* () {
      yield last
      yield async () => {
        entered.resolve(undefined)
        await release.promise
        throw cleanup
      }
      if (reentrant) unloading = ctx.fiber.dispose()
      throw setup
    }))).toBe(setup)

    await entered.promise
    if (!reentrant) expect(ctx.fiber.getEffects()).toHaveLength(1)
    unloading ??= ctx.fiber.dispose()
    let settled = false
    void unloading.then(() => { settled = true })
    expect(settled).toBe(false)
    release.resolve(undefined)
    await unloading
    expect(last).toHaveBeenCalledOnce()
    expect(rollbackReports(ctx)).toMatchObject([{ cause: setup, errors: [cleanup] }])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it.each(['manual', 'owner'] as const)('preserves async setup failure during %s disposal and awaits rollback', async (mode) => {
    const ctx = root()
    const started = barrier()
    const setupRelease = barrier()
    const cleanupStarted = barrier()
    const cleanupRelease = barrier()
    const setup = new Error('async setup failed')
    const cleanup = new Error('rollback failed')
    const last = vi.fn()
    const dispose = ctx.effect(async function* () {
      yield last
      yield async () => {
        cleanupStarted.resolve(undefined)
        await cleanupRelease.promise
        throw cleanup
      }
      started.resolve(undefined)
      await setupRelease.promise
      throw setup
    })
    await started.promise
    const task = mode === 'manual' ? dispose() : ctx.fiber.dispose()
    const result = mode === 'manual' ? expect(task).rejects.toBe(setup) : expect(task).resolves.toBeUndefined()
    let settled = false
    void task.then(() => { settled = true }, () => { settled = true })
    setupRelease.resolve(undefined)
    await cleanupStarted.promise
    expect(settled).toBe(false)
    expect(last).not.toHaveBeenCalled()
    cleanupRelease.resolve(undefined)
    await result
    expect(last).toHaveBeenCalledOnce()
    expect(rollbackReports(ctx)).toMatchObject([{ cause: setup, errors: [cleanup] }])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it('keeps automatic rollback owner-visible after async setup rejects', async () => {
    const ctx = root()
    const entered = barrier()
    const release = barrier()
    const setup = new Error('automatic setup failure')
    const cleanup = new Error('automatic rollback failure')
    const last = vi.fn()
    const effect = ctx.effect(async function* () {
      yield last
      yield async () => {
        entered.resolve(undefined)
        await release.promise
        throw cleanup
      }
      throw setup
    })
    const failed = expect(Promise.resolve(effect)).rejects.toBe(setup)
    await entered.promise
    await failed
    expect(ctx.fiber.getEffects()).toHaveLength(1)
    expect(rollbackReports(ctx)).toEqual([])
    const unloading = ctx.fiber.dispose()
    let settled = false
    void unloading.then(() => { settled = true })
    expect(settled).toBe(false)
    release.resolve(undefined)
    await unloading
    expect(last).toHaveBeenCalledOnce()
    expect(rollbackReports(ctx)).toMatchObject([{ cause: setup, errors: [cleanup] }])
    expect(ctx.fiber.getEffects()).toEqual([])
  })

  it('removes listeners, closes a real connection and preserves the final Session event after a sibling cleanup fails', async () => {
    const ctx = root()
    const server = createServer()
    const sockets = new Set<Socket>()
    server.on('connection', socket => sockets.add(socket))
    onTestFinished(async () => {
      await Promise.all([...sockets].filter(socket => !socket.closed).map(socket => new Promise<void>((resolve) => {
        socket.once('close', () => { resolve() })
        socket.destroy()
      })))
      if (server.listening) await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing TCP address')
    const accepted = once(server, 'connection')
    const client = createConnection({ port: address.port, host: '127.0.0.1' })
    sockets.add(client)
    await once(client, 'connect')
    await accepted
    const closing = [...sockets].map(socket => once(socket, 'close'))
    const event = Symbol('effect-cleanup-event')
    const listener = vi.fn()
    const failure = new Error('sibling cleanup failed')
    const session = Session.create(brandString<SessionId>('effect-cleanup'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'close resources' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    let persisted: ReturnType<Session['snapshotEvents']> = []
    const plugin = await ctx.plugin((owner) => {
      owner.effect(function* () {
        yield owner.on(event, listener, { global: true })
        yield async () => {
          const closed = new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error) reject(error)
              else resolve()
            })
          })
          client.end()
          await Promise.all([...closing, closed])
          session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          persisted = structuredClone(session.snapshotEvents())
        }
        yield () => { throw failure }
      })
    })
    ctx.emit(event)
    expect(listener).toHaveBeenCalledOnce()

    await plugin.dispose()
    expect(plugin.state).toBe(FiberState.DISPOSED)
    expect(server.listening).toBe(false)
    expect([...sockets].every(socket => socket.closed)).toBe(true)
    ctx.emit(event)
    expect(listener).toHaveBeenCalledOnce()
    expect(ctx.logger.buffer.some(message => message.args[0] === failure)).toBe(true)
    expect(persisted.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const replayed = Session.create(brandString<SessionId>('effect-cleanup-replay'), persisted)
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(replayed.snapshotEvents().slice(0, -1)).toEqual(persisted)
  })
})
