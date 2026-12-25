/** Desktop ownership, cancellation, and disposal races with controlled external pipes. */
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec, SubprocessTerminalEnvironment, SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as Desktop from '../src/index.ts'
import { resolveDesktopConfig } from '../src/config.ts'
import { WindowsDesktopError } from '../src/error.ts'
import { DesktopWorker } from '../src/worker-client.ts'
import type { DesktopConfig } from '../src/types.ts'

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface PeerOptions {
  platform?: 'posix' | 'windows'
  capabilities?: Record<string, JsonValue>
  silent?: boolean
  throwWrite?: boolean
  failExit?: boolean
}

interface Channel {
  handle: SubprocessHandle
  operations: string[]
  requestStarted: PromiseWithResolvers<undefined>
  waitStarted: PromiseWithResolvers<undefined>
  respond(value: Record<string, JsonValue>): void
  releaseExit(): void
  deferExit: boolean
  failExit: boolean
  terminated: number
  waited: number
}

class DesktopPeer extends SubprocessRuntime {
  readonly channels: Channel[] = []
  readonly firstSpawn = Promise.withResolvers<Channel>()

  constructor(ctx: Context, private readonly options: PeerOptions) {
    super(ctx)
    ctx.effect(() => async () => {
      this.releaseAll()
      await Promise.all(this.channels.map(channel => channel.handle.done))
    })
  }

  releaseAll(): void {
    for (const channel of this.channels) channel.releaseExit()
  }

  async resolveExecutable(command: string): Promise<string> { return command }
  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: this.options.platform ?? 'windows' }
  }

  spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
    const id = `document-${this.channels.length}`
    const stdout = new PassThrough()
    const done = Promise.withResolvers<SubprocessOutcome>()
    const requestStarted = Promise.withResolvers<undefined>()
    const waitStarted = Promise.withResolvers<undefined>()
    const operations: string[] = []
    const options = this.options
    let initialized = false
    let exited = false
    let pendingId: string | undefined
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        if (!initialized) {
          initialized = true
          callback()
          return
        }
        requestStarted.resolve(undefined)
        if (options.throwWrite) throw new Error('Synchronous pipe write failed')
        const request: unknown = JSON.parse(chunk.toString('utf8'))
        if (!isRecord(request)
          || typeof request.id !== 'string' || typeof request.operation !== 'string') {
          callback(new Error('Invalid desktop request'))
          return
        }
        operations.push(request.operation)
        pendingId = request.id
        if (!options.silent) {
          let value: Record<string, JsonValue>
          switch (request.operation) {
            case 'capabilities':
              value = options.capabilities ?? { excel: true, word: true, outlook: false }
              break
            case 'office_list':
              value = { application: 'excel', documents: [{ id, name: 'Book1', path: null, saved: false }], truncated: false }
              break
            case 'excel_read': {
              const args = request.args
              if (args === null || typeof args !== 'object' || Array.isArray(args) || args.documentId !== id) {
                stdout.write(JSON.stringify({ id: request.id, ok: false, error: {
                  code: 'WINDOWS_DESKTOP_STALE_DOCUMENT', message: 'List this conversation\'s documents again.',
                } }) + '\n')
                callback()
                return
              }
              value = { documentId: id, sheet: 'Sheet1', range: 'A1', values: [[42]] }
              break
            }
            default:
              value = { query: 'processes', items: [], truncated: false }
          }
          stdout.write(JSON.stringify({ id: request.id, ok: true, value }) + '\n')
        }
        callback()
      },
    })
    const releaseExit = (): void => {
      if (exited) return
      exited = true
      stdin.destroy()
      stdout.end()
      done.resolve({ exitCode: 0, signal: null })
    }
    const handle: SubprocessHandle = {
      stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: done.promise,
      terminate: () => {
        channel.terminated++
        if (!channel.deferExit) releaseExit()
      },
      waitForExit: async (signal) => {
        channel.waited++
        waitStarted.resolve(undefined)
        if (channel.failExit) return false
        if (exited) return true
        if (signal?.aborted) return false
        const cancelled = Promise.withResolvers<boolean>()
        const abort = (): void => { cancelled.resolve(false) }
        signal?.addEventListener('abort', abort, { once: true })
        try {
          return await Promise.race([done.promise.then(() => true), cancelled.promise])
        } finally {
          signal?.removeEventListener('abort', abort)
        }
      },
    }
    const channel: Channel = {
      handle, operations, requestStarted, waitStarted, releaseExit, deferExit: false,
      failExit: options.failExit ?? false, terminated: 0, waited: 0,
      respond(value) {
        if (pendingId === undefined) throw new Error('No desktop request is waiting for a response')
        stdout.write(JSON.stringify({ id: pendingId, ok: true, value }) + '\n')
      },
    }
    this.channels.push(channel)
    this.firstSpawn.resolve(channel)
    return handle
  }

  async spawnTerminal(): Promise<SubprocessTerminalHandle> { throw new Error('Unexpected PTY allocation') }
}

async function fixture(options: PeerOptions = {}) {
  const ctx = new Context()
  onTestFinished(async () => {
    const installed = ctx.get('subprocess')
    if (installed instanceof DesktopPeer) installed.releaseAll()
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(DesktopPeer, options)
  if (!(ctx.subprocess instanceof DesktopPeer)) throw new Error('Missing external desktop peer')
  const peer = ctx.subprocess
  const mount = (config: Partial<DesktopConfig> = {}) => ctx.plugin(Desktop, resolveDesktopConfig(config))
  const call = (
    agent: Agent, name: string, args: Record<string, JsonValue>, signal = new AbortController().signal,
  ) => executeToolFixture(ctx, {
    agent, name, arguments: args, signal, callId: brandString<ToolCallId>('desktop-lifecycle-call'),
  })
  return { ctx, peer, harness, mount, call }
}

describe('Windows desktop plugin lifecycle', () => {
  it('does not start a worker or register tools outside Windows', async () => {
    const f = await fixture({ platform: 'posix' })
    const plugin = await f.mount()
    expect(f.peer.channels).toHaveLength(0)
    expect(f.ctx.tools.getAll()).toEqual([])
    await plugin.dispose()
  })

  it('rejects invalid capability data and joins the failed startup probe', async () => {
    const f = await fixture({ capabilities: { excel: true, word: 'present', outlook: false } })
    await expect(f.mount()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' })
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.channels).toHaveLength(1)
    expect(f.peer.channels[0]).toMatchObject({ terminated: 1, waited: 1 })
  })

  it('cancels and records pending write approval when the plugin unloads', async () => {
    const f = await fixture()
    await f.ctx.plugin(ApprovalService)
    const plugin = await f.mount({ enableMutations: true })
    const agent = await f.harness.create(brandString<SessionId>('desktop-unload-during-approval'))
    agent.session.append('turn/start', { turn: 1 })
    const asked = Promise.withResolvers<ApprovalRequest>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    const decisions: ApprovalOutcome[] = []
    f.ctx.on('approval/request', (request) => {
      asked.resolve(request)
      return answer.promise
    })
    f.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'approval/decided') decisions.push(event.data.outcome)
    })
    const controller = new AbortController()
    const pending = f.call(agent, 'windows_excel_write', {
      documentId: 'selected-workbook', sheet: 'Sheet1', range: 'A1', values: [[42]],
    }, controller.signal)
    try {
      const request = await asked.promise
      expect(request.signal?.aborted).toBe(false)
      await plugin.dispose()
      expect(request.signal?.aborted).toBe(true)
      expect(await pending).toMatchObject({
        isError: true, error: { info: { code: 'WINDOWS_DESKTOP_DISPOSED' } },
      })
      expect(decisions).toEqual(['cancelled'])
      answer.resolve('allowed-once')
      await answer.promise
      expect(f.peer.channels.map(channel => channel.operations)).toEqual([['capabilities']])
      expect(f.ctx.tools.getAll()).toEqual([])
    } finally {
      controller.abort()
      answer.resolve('cancelled')
      await pending
    }
  })

  it('expires a pending approval when its service is replaced and requires a new decision', async () => {
    const f = await fixture()
    const approval = await f.ctx.plugin(ApprovalService)
    await f.mount({ enableMutations: true })
    const offered = f.ctx.tools.getAll().map(tool => tool.name)
    const agent = await f.harness.create(brandString<SessionId>('desktop-approval-replaced'))
    agent.session.append('turn/start', { turn: 1 })
    const asked = Promise.withResolvers<ApprovalRequest>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    const requests: ApprovalRequest[] = []
    const decisions: ApprovalOutcome[] = []
    f.ctx.on('approval/request', (request) => {
      requests.push(request)
      if (requests.length > 1) return Promise.resolve<ApprovalOutcome>('allowed-once')
      asked.resolve(request)
      return answer.promise
    })
    f.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'approval/decided') decisions.push(event.data.outcome)
    })
    const args = { documentId: 'selected-workbook', sheet: 'Sheet1', range: 'A1', values: [[42]] }
    const pending = f.call(agent, 'windows_excel_write', args)
    try {
      const request = await asked.promise
      await approval.dispose()
      expect(request.signal?.aborted).toBe(true)
      await f.ctx.plugin(ApprovalService)
      answer.resolve('allowed-once')
      expect(await pending).toMatchObject({
        isError: true, error: { info: { code: 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE' } },
      })
      expect(decisions).toEqual(['cancelled'])
      expect(f.peer.channels.map(channel => channel.operations)).toEqual([['capabilities']])
      expect(await f.call(agent, 'windows_excel_write', args)).toMatchObject({ isError: false })
      expect(requests).toHaveLength(2)
      expect(decisions).toEqual(['cancelled', 'allowed-once'])
      expect(f.peer.channels.map(channel => channel.operations)).toEqual([['capabilities'], ['excel_write']])
      expect(f.ctx.tools.getAll().map(tool => tool.name)).toEqual(offered)
    } finally {
      answer.resolve('cancelled')
      await pending
    }
  })

  it('cancels an approved queued write when approval unloads without interrupting the active read', async () => {
    const options: PeerOptions = {}
    const f = await fixture(options)
    const approval = await f.ctx.plugin(ApprovalService)
    await f.mount({ enableMutations: true })
    const agent = await f.harness.create(brandString<SessionId>('desktop-approval-queued'))
    agent.session.append('turn/start', { turn: 1 })
    const decided = Promise.withResolvers<undefined>()
    f.ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    f.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'approval/decided') decided.resolve(undefined)
    })
    options.silent = true
    const reading = f.call(agent, 'windows_desktop_query', { query: 'processes' })
    await nextTurn()
    const channel = f.peer.channels[1]
    if (channel === undefined) throw new Error('The read worker did not start')
    await channel.requestStarted.promise
    const writing = f.call(agent, 'windows_excel_write', {
      documentId: 'selected-workbook', sheet: 'Sheet1', range: 'A1', values: [[42]],
    })
    await decided.promise
    // Drain the granted call's promise continuations while its worker is held
    // behind the read response, so unload happens after the write is queued.
    await nextTurn()
    await approval.dispose()
    options.silent = false
    channel.respond({ query: 'processes', items: [], truncated: false })
    expect(await reading).toMatchObject({ isError: false })
    expect(await writing).toMatchObject({
      isError: true, error: { info: { code: 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE' } },
    })
    expect(channel.operations).toEqual(['system_query'])
    expect(channel).toMatchObject({ terminated: 0, waited: 0 })
  })

  it('reports unknown effects and stops the worker when approval unloads after a write was sent', async () => {
    const options: PeerOptions = {}
    const f = await fixture(options)
    const approval = await f.ctx.plugin(ApprovalService)
    await f.mount({ enableMutations: true })
    const agent = await f.harness.create(brandString<SessionId>('desktop-approval-in-flight'))
    agent.session.append('turn/start', { turn: 1 })
    f.ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    options.silent = true
    const controller = new AbortController()
    const pending = f.call(agent, 'windows_excel_write', {
      documentId: 'selected-workbook', sheet: 'Sheet1', range: 'A1', values: [[42]],
    }, controller.signal)
    try {
      await nextTurn()
      const channel = f.peer.channels[1]
      if (channel === undefined) throw new Error('The mutation worker did not start')
      await channel.requestStarted.promise
      await approval.dispose()
      await nextTurn()
      expect(channel.terminated).toBe(1)
      expect(await pending).toMatchObject({
        isError: true, error: { info: { code: 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN' } },
      })
      expect(channel).toMatchObject({ operations: ['excel_write'], waited: 1 })
      expect(f.peer.channels).toHaveLength(2)
    } finally {
      controller.abort()
      await pending
    }
  })

  it('keeps document handles local to each Agent and unregisters tools on unload', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const first = await f.harness.create(brandString<SessionId>('desktop-first'))
    const second = await f.harness.create(brandString<SessionId>('desktop-second'))
    expect(await f.call(first, 'windows_office_list', { application: 'excel' })).toMatchObject({ isError: false })
    expect(await f.call(second, 'windows_office_list', { application: 'excel' })).toMatchObject({ isError: false })
    expect(await f.call(second, 'windows_excel_read', { documentId: 'document-1', sheet: 'Sheet1', range: 'A1' }))
      .toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_STALE_DOCUMENT' } } })
    expect(await f.call(first, 'windows_excel_read', { documentId: 'document-1', sheet: 'Sheet1', range: 'A1' }))
      .toMatchObject({ isError: false, value: { documentId: 'document-1', values: [[42]] } })
    expect(f.peer.channels).toHaveLength(3)
    expect(f.peer.channels.map(channel => channel.operations)).toEqual([
      ['capabilities'], ['office_list', 'excel_read'], ['office_list', 'excel_read'],
    ])
    await plugin.dispose()
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.peer.channels.every(channel => channel.waited === 1)).toBe(true)
  })

  it('disposes an Agent safely after the plugin has already unloaded and before unload', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const h1 = await f.ctx.agents.create({ sessionId: brandString<SessionId>('desktop-before-plugin-dispose') })
    await f.call(h1.agent, 'windows_desktop_query', { query: 'processes' })
    await h1.dispose()
    const h2 = await f.ctx.agents.create({ sessionId: brandString<SessionId>('desktop-after-plugin-dispose') })
    await f.call(h2.agent, 'windows_desktop_query', { query: 'processes' })
    await plugin.dispose()
    await h2.dispose()
  })

  it('joins Agent cleanup already waiting for exit before completing plugin unload', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const agentHandle = await f.ctx.agents.create({ sessionId: brandString<SessionId>('desktop-disposal-overlap') })
    const agent = agentHandle.agent
    await f.call(agent, 'windows_desktop_query', { query: 'processes' })
    const channel = f.peer.channels[1]
    if (channel === undefined) throw new Error('Agent worker did not start')
    channel.deferExit = true
    const agentDisposal = agentHandle.dispose()
    await channel.waitStarted.promise

    const unloading = Promise.withResolvers<undefined>()
    plugin.ctx.effect(() => () => { unloading.resolve(undefined) })
    let pluginSettled = false
    const pluginDisposal = plugin.dispose().then(() => { pluginSettled = true })
    await unloading.promise
    // Unload has entered its disposer set; drain its promise continuations while
    // the external process remains held behind the explicit exit barrier.
    await nextTurn()
    expect(pluginSettled).toBe(false)
    expect(channel.waited).toBe(1)
    channel.releaseExit()
    await Promise.all([agentDisposal, pluginDisposal])
    expect(pluginSettled).toBe(true)
  })

  it('reports every failed worker exit while still joining all workers during plugin unload', async () => {
    const f = await fixture()
    const plugin = await f.mount()
    const reported: unknown[] = []
    f.ctx.logger.exporter({
      export(message) {
        if (message.type === 'error' && message.fiber?.deref() === plugin) {
          const error: unknown = message.args[0]
          reported.push(error)
        }
      },
    })
    for (const suffix of ['first', 'successful', 'last']) {
      const agent = await f.harness.create(brandString<SessionId>(`desktop-unload-${suffix}`))
      expect(await f.call(agent, 'windows_desktop_query', { query: 'processes' })).toMatchObject({ isError: false })
    }
    const workers = f.peer.channels.slice(1)
    expect(workers).toHaveLength(3)
    for (const [index, channel] of workers.entries()) {
      if (index === 1) continue
      // The provider cannot confirm these exits. A successful middle worker
      // must still be joined despite the first worker's failed cleanup.
      channel.deferExit = true
      channel.failExit = true
    }

    // Cordis reports unload failures through its logger rather than rejecting
    // Fiber.dispose(). Observe the real exporter, including every aggregated
    // child failure, so a swallowed or prematurely stopped cleanup fails here.
    await plugin.dispose()
    const failures = reported.filter(error => error instanceof WindowsDesktopError)
    expect(failures).toHaveLength(2)
    for (const failure of failures) expect(failure.code).toBe('WINDOWS_DESKTOP_CLEANUP_FAILED')
    expect(workers.map(channel => ({ terminated: channel.terminated, waited: channel.waited }))).toEqual([
      { terminated: 1, waited: 1 }, { terminated: 1, waited: 1 }, { terminated: 1, waited: 1 },
    ])
    expect(f.ctx.tools.getAll()).toEqual([])
    // External release is test-owned; it is deliberately separate from the
    // plugin's failed confirmation and prevents dangling mock process handles.
    f.peer.releaseAll()
    await Promise.all(workers.map(channel => channel.handle.done))
  })
})

describe('desktop worker failure settlement', () => {
  it('reports unknown write effects as well as cleanup failure and disables later work', async () => {
    const f = await fixture({ silent: true, failExit: true })
    const worker = new DesktopWorker(f.peer, resolveDesktopConfig({}))
    const controller = new AbortController()
    const pending = worker.request('excel_write', { documentId: 'selected' }, controller.signal)
    const failure = pending.catch((error: unknown) => error)
    const channel = await f.peer.firstSpawn.promise
    await channel.requestStarted.promise
    controller.abort(new Error('Stop the write'))
    const error = await failure
    expect(error).toHaveProperty('code', 'WINDOWS_DESKTOP_CLEANUP_FAILED')
    expect(error).toHaveProperty('message', expect.stringContaining('write outcome is unknown'))
    await expect(worker.request('system_query', { query: 'processes' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
    expect(channel.operations).toEqual(['excel_write'])
    await expect(worker.dispose()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
  })

  it('settles a synchronous pipe write failure before later disposal aborts its request wait', async () => {
    const f = await fixture({ throwWrite: true })
    const worker = new DesktopWorker(f.peer, resolveDesktopConfig({}))
    await expect(worker.request('system_query', { query: 'processes' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE' })
    await worker.dispose()
    // Vitest treats any unobserved rejection from the abandoned reply waiter as
    // a test error; give the abort notification its complete event-loop turn.
    await nextTurn()
    expect(f.peer.channels[0]).toMatchObject({ terminated: 1, waited: 1 })
  })
})
