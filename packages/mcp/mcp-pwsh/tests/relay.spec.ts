/** Pipe framing and managed relay lifetime with external process streams substituted. */
import { PassThrough, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SubprocessRuntime, { type SubprocessHandle, type SubprocessSpawnSpec, type SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { relayFrames, startRelay } from '../src/relay.ts'
import type { GatewayRequestId, GatewayResponse } from '../src/protocol.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

class RelayProcess extends SubprocessRuntime {
  readonly output = new PassThrough()
  readonly completed = Promise.withResolvers<{ exitCode: number; signal: null }>()
  readonly requestReceived = Promise.withResolvers<Record<string, unknown>>()
  readonly responseReceived = Promise.withResolvers<Record<string, unknown>>()
  readonly exited = Promise.withResolvers<undefined>()
  readonly terminate = vi.fn(() => {
    this.output.end()
    this.completed.resolve({ exitCode: 0, signal: null })
    this.exited.resolve(undefined)
  })
  readonly writes: string[] = []
  spec?: SubprocessSpawnSpec
  ready = true
  missingStdin = false
  missingStdout = false
  writeFailure = false
  private input = ''
  private sourceRead = false
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      if (this.writeFailure) { callback(new Error('relay stdin failed')); return }
      this.input += chunk.toString('utf8')
      let end: number
      while ((end = this.input.indexOf('\n')) >= 0) {
        const line = this.input.slice(0, end)
        this.input = this.input.slice(end + 1)
        this.writes.push(line)
        if (!this.sourceRead) {
          this.sourceRead = true
          continue
        }
        const message = JSON.parse(line) as Record<string, unknown>
        if (message.type === 'configure') {
          this.requestReceived.resolve(message)
          if (this.ready) this.send({ type: 'ready', relayPid: 400, pipeName: message.pipeName })
        } else {
          this.responseReceived.resolve(message)
        }
      }
      callback()
    },
  })

  constructor(ctx: Context) {
    super(ctx)
    ctx.effect(() => () => { this.terminate(); this.stdin.destroy(); this.output.destroy() })
  }
  async resolveExecutable(command: string): Promise<string> { return command }
  async terminalEnvironment() { return { platform: 'windows' as const } }
  async spawnTerminal(): Promise<SubprocessTerminalHandle> { throw new Error('This fixture only substitutes a relay process') }
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spec = spec
    spec.signal?.addEventListener('abort', () => { this.terminate() }, { once: true })
    return {
      stdin: this.missingStdin ? undefined : this.stdin, stdout: this.missingStdout ? undefined : this.output,
      stderr: undefined, control: undefined, collected: {},
      done: this.completed.promise, terminate: this.terminate,
      waitForExit: async () => { await this.exited.promise; return true },
    }
  }
  send(message: unknown): void { this.output.write(`${JSON.stringify(message)}\n`) }
}

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(RelayProcess)
  const child = ctx.subprocess as RelayProcess
  return { ctx, child }
}

function options(request: (value: unknown) => Promise<GatewayResponse>, signal = new AbortController().signal) {
  return {
    executable: 'powershell.exe', cwd: '/trusted-host', clientPid: 500,
    maxRequestBytes: 4096, maxResponseBytes: 4096,
    connectTimeoutMs: 500, requestTimeoutMs: 1000, graceMs: 100,
    signal, request,
  }
}

describe('MCP relay frames', () => {
  it('decodes fragmented Unicode and coalesced lines at exact complete byte limits', () => {
    const values: unknown[] = []
    const data = Buffer.from('{"text":"中文😀"}\n')
    const frames = relayFrames(data.length, value => values.push(value))
    for (const byte of data) frames.push(Uint8Array.of(byte))
    frames.push(Buffer.from('1\n2\n3\n'))
    frames.finish()
    expect(values).toEqual([{ text: '中文😀' }, 1, 2, 3])
    expect(() => { relayFrames(data.length - 1, () => undefined).push(data) }).toThrow('byte limit')
  })

  it('rejects malformed UTF-8, BOM JSON, invalid JSON, and incomplete close', () => {
    for (const data of [Buffer.from([0xff, 10]), Buffer.from('\ufeff{}\n'), Buffer.from('{bad}\n')]) {
      expect(() => { relayFrames(50, () => undefined).push(data) }).toThrow('strict UTF-8 JSON')
    }
    const frames = relayFrames(20, () => undefined)
    frames.push(Buffer.from('{"x":1}'))
    expect(() => { frames.finish() }).toThrow('incomplete frame')
  })
})

describe('managed PowerShell relay', () => {
  it.each([
    { type: 'fatal', error: { name: 'NativeError', code: 'PIPE_DENIED', message: 'Pipe access failed' } },
    { type: 'fatal', extra: true },
    { type: 'fatal', error: null },
    { type: 'fatal', error: { extra: true } },
    { type: 'fatal', error: { name: 0, code: 'x', message: 'x' } },
    { type: 'fatal', error: { name: 'x', code: 0, message: 'x' } },
    { type: 'fatal', error: { name: 'x', code: 'x', message: 0 } },
    { type: 'ready', relayPid: 400, pipeName: 'foreign-name' },
    { type: 'request', request: { id: 'early', method: 'servers', params: {} } },
    [],
  ])('fails an unpublished relay on an invalid or fatal envelope: %j', async (envelope) => {
    const { ctx, child } = await fixture()
    child.ready = false
    const setup = startRelay(ctx, options(async () => { throw new Error('No request before readiness') }))
    const rejected = expect(setup).rejects.toMatchObject({ code: 'MCP_PWSH_TRANSPORT_ERROR' })
    await child.requestReceived.promise
    child.send(envelope)
    await rejected
    expect(child.terminate).toHaveBeenCalled()
  })

  it.each(['missing-stdin', 'closed-stdin', 'failed-stdin', 'missing-stdout', 'text-stdout', 'closed-stdout', 'process-exit', 'process-error'] as const)(
    'reclaims a failed relay process: %s', async (mode) => {
      const { ctx, child } = await fixture()
      child.ready = false
      child.missingStdin = mode === 'missing-stdin'
      child.missingStdout = mode === 'missing-stdout'
      child.writeFailure = mode === 'failed-stdin'
      if (mode === 'closed-stdin') child.stdin.destroy()
      if (mode === 'text-stdout') child.output.setEncoding('utf8')
      const setup = startRelay(ctx, options(async () => { throw new Error('No client before readiness') }))
      const rejected = expect(setup).rejects.toThrow()
      if (mode === 'text-stdout' || mode === 'closed-stdout' || mode === 'process-exit' || mode === 'process-error') {
        await child.requestReceived.promise
        if (mode === 'text-stdout') child.output.write('unexpected text\n')
        if (mode === 'closed-stdout') child.output.end()
        if (mode === 'process-exit') child.completed.resolve({ exitCode: 1, signal: null })
        if (mode === 'process-error') child.completed.reject(new Error('spawn failed'))
      }
      await rejected
      expect(child.terminate).toHaveBeenCalled()
    },
  )

  it('rejects a duplicate readiness announcement after authenticating the endpoint', async () => {
    const { ctx, child } = await fixture()
    const relay = await startRelay(ctx, options(async () => { throw new Error('No client') }))
    child.send({ type: 'ready', relayPid: relay.relayPid, pipeName: relay.pipeName })
    await child.completed.promise
    expect(relay.signal.aborted).toBe(true)
    await relay.close()
  })

  it('rejects an oversized response before writing it to the relay', async () => {
    const { ctx, child } = await fixture()
    const relay = await startRelay(ctx, options(async () => ({ id: brandString<GatewayRequestId>('r1'), ok: true, value: 'x'.repeat(5000) })))
    child.send({ type: 'request', request: { id: 'r1', method: 'servers', params: {} } })
    await child.completed.promise
    expect(relay.signal.reason).toMatchObject({ code: 'MCP_PWSH_TRANSPORT_ERROR' })
    expect(child.writes).toHaveLength(2)
    await relay.close()
  })

  it('sends only trusted source and fixed endpoint data, then routes a bounded request and response', async () => {
    const { ctx, child } = await fixture()
    const id = brandString<GatewayRequestId>('r1')
    const dispatch = vi.fn(async (): Promise<GatewayResponse> => ({ id, ok: true, value: ['demo'] }))
    const relay = await startRelay(ctx, options(dispatch))
    const configuration = await child.requestReceived.promise
    expect(configuration).toEqual({
      type: 'configure', pipeName: relay.pipeName, hostPid: process.pid, clientPid: 500,
      maxRequestBytes: 4096, maxResponseBytes: 4096, connectTimeoutMs: 500, requestTimeoutMs: 1000,
    })
    expect(child.spec?.env).toBeUndefined()
    expect(child.spec?.argv.slice(1, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const loader = Buffer.from(child.spec!.argv.at(-1)!, 'base64').toString('utf16le')
    expect(loader).toContain('OpenStandardInput')
    expect(loader).not.toContain('Console]::In')
    child.send({ type: 'request', request: { id, method: 'servers', params: {} } })
    expect(await child.responseReceived.promise).toEqual({ type: 'response', response: { id, ok: true, value: ['demo'] } })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ id, method: 'servers', params: {} })
    await relay.close()
    expect(relay.signal.aborted).toBe(true)
    expect(child.terminate).toHaveBeenCalled()
    await relay.close()
  })

  it('terminates on an overlapping request and waits for the accepted handler to settle', async () => {
    const { ctx, child } = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<GatewayResponse>()
    const relay = await startRelay(ctx, options(async () => { entered.resolve(undefined); return release.promise }))
    const request = { type: 'request', request: { id: 'r1', method: 'servers', params: {} } }
    child.send(request)
    await entered.promise
    child.send({ ...request, request: { ...request.request, id: 'r2' } })
    await child.completed.promise
    expect(relay.signal.aborted).toBe(true)
    const settled = vi.fn()
    const closing = relay.close().then(settled)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    release.resolve({ id: brandString<GatewayRequestId>('r1'), ok: true, value: null })
    await closing
    expect(settled).toHaveBeenCalledOnce()
  })

  it('aborts an unpublished launch and awaits the process range', async () => {
    const { ctx, child } = await fixture()
    child.ready = false
    const controller = new AbortController()
    const setup = startRelay(ctx, options(async () => { throw new Error('No client before readiness') }, controller.signal))
    const rejected = expect(setup).rejects.toMatchObject({ code: 'MCP_PWSH_TRANSPORT_ERROR' })
    await child.requestReceived.promise
    controller.abort(new Error('caller cancelled'))
    await rejected
    expect(child.terminate).toHaveBeenCalled()
    expect(child.output.readableEnded).toBe(true)
  })
})
