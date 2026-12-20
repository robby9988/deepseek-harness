import { Buffer } from 'node:buffer'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { IPty } from 'node-pty'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '../src/index.ts'
import { WindowsJobTerminalHandle, launchWindowsTerminal, requireConptyHost } from '../src/windows-terminal.ts'
import { runWindowsTerminalRelay } from '../src/windows-terminal-relay.ts'
import { parseWindowsJobLimits, parseWindowsStartRequest } from '../src/runner-protocol.ts'
import { resolveConfig } from '../src/config.ts'
import type { launchWindowsJob } from '../src/windows-job.ts'
import {
  parseWindowsTerminalControl, parseWindowsTerminalEvent, parseWindowsTerminalRequest,
  terminalFrame, WindowsTerminalFrames, WINDOWS_TERMINAL_REQUEST, TERMINAL_FRAME_BYTES,
} from '../src/windows-terminal-protocol.ts'

class FakePty implements IPty {
  pid = 4321
  cols = 80
  rows = 24
  process = 'pwsh.exe'
  handleFlowControl = false
  data = new Set<(text: string) => void>()
  exits = new Set<(event: { exitCode: number }) => void>()
  onData = (callback: (text: string) => void) => { this.data.add(callback); return { dispose: () => { this.data.delete(callback) } } }
  onExit = (callback: (event: { exitCode: number }) => void) => {
    this.exits.add(callback)
    return { dispose: () => { this.exits.delete(callback) } }
  }
  write = vi.fn()
  resize = vi.fn()
  pause = vi.fn()
  resume = vi.fn()
  clear = vi.fn()
  kill = vi.fn()
  emit(text: string): void { for (const listener of this.data) listener(text) }
  exit(exitCode: number): void { for (const listener of this.exits) listener({ exitCode }) }
}

function transport() {
  const direct = Promise.withResolvers<{ exitCode: number | null; signal: null }>()
  const empty = Promise.withResolvers<undefined>()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const owner = {
    signal: vi.fn(), waitForExit: () => empty.promise, terminateForHostExit: vi.fn(),
  }
  return { stdin, stdout, stderr, direct, empty, owner,
    launch: { stdin, stdout, stderr, direct: direct.promise, owner },
    settle: () => { direct.resolve({ exitCode: 1, signal: null }); empty.resolve(undefined) },
  }
}

describe('Windows terminal private protocol', () => {
  it('classifies known pre-ConPTY Windows releases before allocating any process', () => {
    expect(() => { requireConptyHost('win32', '10.0.17134') }).toThrow('1809')
    expect(() => { requireConptyHost('win32', '6.3.9600') }).toThrow('1809')
    expect(() => { requireConptyHost('win32', '10.0.17763') }).not.toThrow()
    expect(() => { requireConptyHost('win32', '10.0.26100') }).not.toThrow()
    expect(() => { requireConptyHost('linux', '6.8.0') }).not.toThrow()
    expect(() => { requireConptyHost('win32', 'unknown future version') }).not.toThrow()
  })

  it('waits for node-pty asynchronous PID publication before publishing readiness', async () => {
    const target = new FakePty()
    target.pid = 0
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const events: unknown[] = []
    const frames = new WindowsTerminalFrames()
    stdout.on('data', (chunk: Buffer) => { frames.push(chunk, value => events.push(value)) })
    const host = {
      stdin, stdout,
      env: { [WINDOWS_TERMINAL_REQUEST]: JSON.stringify({ env: {}, rows: 24, cols: 80, terminalType: 'dumb' }) },
      cwd: () => 'C:\\work',
    }
    const running = runWindowsTerminalRelay(['pwsh.exe'], host, { spawn: () => target })
    expect(events).toHaveLength(0)
    target.pid = 321
    await vi.waitFor(() => { expect(events).toEqual([{ type: 'ready', pid: 321 }]) })
    target.emit('ready output')
    target.exit(0)
    await running
    expect(events.map(parseWindowsTerminalEvent).map(event => event.type)).toEqual(['ready', 'data', 'exit'])
    stdin.destroy(); stdout.destroy()
  })

  it('retains UTF-8 across pipe boundaries and rejects malformed or oversized frames', () => {
    const frames = new WindowsTerminalFrames()
    const values: unknown[] = []
    const input = Buffer.from(terminalFrame({ type: 'write', data: '中文 😀\n' }))
    for (const byte of input) frames.push(Buffer.from([byte]), value => values.push(value))
    frames.end()
    expect(values).toEqual([{ type: 'write', data: '中文 😀\n' }])
    expect(() => { frames.push(Buffer.from([0xff, 10]), () => {}) }).toThrow()
    expect(() => { new WindowsTerminalFrames().push(Buffer.alloc(TERMINAL_FRAME_BYTES, 32), () => {}) }).toThrow('byte limit')
    const partial = new WindowsTerminalFrames()
    partial.push(Buffer.from('{'), () => {})
    expect(() => { partial.end() }).toThrow('incomplete frame')
  })

  it('bounds dimensions, PID, base64 and request keys before native operations', () => {
    expect(parseWindowsTerminalRequest(JSON.stringify({ env: {}, cols: 80, rows: 24, terminalType: 'dumb' }))).toMatchObject({ cols: 80 })
    expect(() => parseWindowsTerminalRequest(undefined)).toThrow('missing')
    expect(() => parseWindowsTerminalControl({ type: 'resize', cols: 0, rows: 24 })).toThrow('malformed')
    expect(() => parseWindowsTerminalEvent({ type: 'ready', pid: 0 })).toThrow('malformed')
    expect(() => parseWindowsTerminalEvent({ type: 'data', base64: '%%%' })).toThrow('malformed')
    expect(() => parseWindowsTerminalEvent({ type: 'exit', outcome: { exitCode: -1, signal: null } })).toThrow('malformed')
    expect(() => terminalFrame({ type: 'write', data: 'x'.repeat(TERMINAL_FRAME_BYTES) })).toThrow('byte limit')
  })

  it('forwards only the explicit target environment, frames output and releases relay listeners', async () => {
    const target = new FakePty()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const chunks: Buffer[] = []
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: 'bootstrap only',
      [WINDOWS_TERMINAL_REQUEST]: JSON.stringify({ env: { TERM: 'dumb', TARGET: 'yes' }, cols: 100, rows: 30, terminalType: 'dumb' }),
    }
    const host = { env, stdin, stdout, cwd: () => 'C:\\work', exitCode: 99 }
    const spawn = vi.fn(() => target)
    const running = runWindowsTerminalRelay(['pwsh.exe', '-NoProfile'], host, { spawn })
    expect(env[WINDOWS_TERMINAL_REQUEST]).toBeUndefined()
    expect(spawn).toHaveBeenCalledWith('pwsh.exe', ['-NoProfile'], expect.objectContaining({ env: { TERM: 'dumb', TARGET: 'yes' }, useConptyDll: true }))
    stdin.write(terminalFrame({ type: 'write', data: 'Write-Output 中文\r' }))
    stdin.write(terminalFrame({ type: 'resize', rows: 40, cols: 120 }))
    expect(target.write).toHaveBeenCalledWith('Write-Output 中文\r')
    expect(target.resize).toHaveBeenCalledWith(120, 40)
    const text = '中文😀'.repeat(30_000)
    target.emit(text)
    target.exit(5)
    await running
    const values: unknown[] = []
    new WindowsTerminalFrames().push(Buffer.concat(chunks), value => values.push(value))
    const events = values.map(parseWindowsTerminalEvent)
    const data = events.flatMap(event => event.type === 'data' ? [Buffer.from(event.base64, 'base64')] : [])
    expect(Buffer.concat(data).toString('utf8')).toBe(text)
    expect(events[0]).toEqual({ type: 'ready', pid: 4321 })
    expect(events.at(-1)).toEqual({ type: 'exit', outcome: { exitCode: 5, signal: null } })
    expect(target.data.size + target.exits.size).toBe(0)
    expect(stdin.listenerCount('data')).toBe(0)
    expect(host.exitCode).toBe(0)
    stdin.destroy(); stdout.destroy()
  })

  it('pauses native output on backpressure and fails closed on malformed controls', async () => {
    const target = new FakePty()
    const stdin = new PassThrough()
    const callbacks: Array<() => void> = []
    const stdout = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { callbacks.push(callback) } })
    const host = { stdin, stdout, env: { [WINDOWS_TERMINAL_REQUEST]: JSON.stringify({ env: {}, rows: 24, cols: 80, terminalType: 'dumb' }) }, cwd: () => 'C:\\work', exitCode: 0 }
    const running = runWindowsTerminalRelay(['pwsh.exe'], host, { spawn: () => target })
    expect(target.pause).toHaveBeenCalledOnce()
    callbacks.shift()?.()
    await vi.waitFor(() => { expect(target.resume).toHaveBeenCalledOnce() })
    stdin.write('{"type":"resize","cols":0,"rows":24}\n')
    await running
    expect(target.kill).toHaveBeenCalledOnce()
    expect(host.exitCode).toBe(127)
    callbacks.splice(0).forEach((callback) => { callback() })
    stdin.destroy(); stdout.destroy()
  })
})

describe('Windows Job terminal ownership', () => {
  it('owns unpublished relay allocation through provider disposal and a late ready frame', async () => {
    const t = transport()
    vi.resetModules()
    vi.doMock('../src/windows-job.ts', () => ({ probeWindowsJob: () => true, launchWindowsJob: () => t.launch }))
    vi.doMock('@deepseek-ai/dsh-lazy-require', () => ({ createLazyRequire: () => () => ({}) }))
    let fiber: { dispose(): Promise<void> } | undefined
    try {
      const { default: Runtime } = await import('../src/index.ts')
      const ctx = new Context()
      fiber = await ctx.plugin(Runtime)
      const runtime = ctx.subprocess as InstanceType<typeof Runtime>
      runtime.internals.platform = 'win32'
      const allocating = runtime.spawnTerminal({
        argv: ['pwsh.exe'], cwd: 'C:\\work', cols: 80, rows: 24, terminalType: 'dumb', graceMs: 100,
      })
      const failed = expect(allocating).rejects.toThrow('provider was disposed')
      let disposed = false
      const disposing = fiber.dispose().then(() => { disposed = true })
      await vi.waitFor(() => { expect(t.owner.signal).toHaveBeenCalledWith('SIGKILL') })
      expect(disposed).toBe(false)
      t.stdout.write(terminalFrame({ type: 'ready', pid: 123 }))
      t.settle()
      await failed
      await disposing
      expect(disposed).toBe(true)
    } finally {
      t.settle()
      await fiber?.dispose()
      vi.doUnmock('../src/windows-job.ts')
      vi.doUnmock('@deepseek-ai/dsh-lazy-require')
      vi.resetModules()
    }
  })

  it('publishes a real shell identity and waits for the complete Job on termination', async () => {
    const t = transport()
    const handle = new WindowsJobTerminalHandle(t.launch)
    const allocating = handle.initialized()
    t.stdout.write(terminalFrame({ type: 'ready', pid: 999 }))
    expect(await allocating).toBe(handle)
    const output: Buffer[] = []
    handle.output.on('data', (chunk: Buffer) => output.push(chunk))
    t.stdout.write(terminalFrame({ type: 'data', base64: Buffer.from('result\n').toString('base64') }))
    await handle.write('hello\r')
    await handle.resize(120, 30)
    const written: unknown = t.stdin.read()
    expect(Buffer.isBuffer(written) ? written.toString() : undefined).toContain('hello\\r')
    expect(Buffer.concat(output).toString()).toBe('result\n')
    expect(await handle.inspectForeground()).toEqual({ processGroupId: 999, inputWaiting: false })
    t.stdout.write(terminalFrame({ type: 'exit', outcome: { exitCode: 7, signal: null } }))
    await expect(handle.done).resolves.toEqual({ exitCode: 7, signal: null })
    let closed = false
    const stopping = handle.terminate().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(await handle.inspectActivity()).toMatchObject({ state: 'unknown' })
    t.settle()
    await stopping
    expect(await handle.inspectActivity()).toMatchObject({ state: 'idle' })
    expect(t.owner.signal).toHaveBeenCalledWith('SIGKILL')
  })

  it('does not release cancelled allocation until the Job is observed empty', async () => {
    const t = transport()
    const handle = new WindowsJobTerminalHandle(t.launch)
    const controller = new AbortController()
    const reason = new Error('cancel allocation')
    const allocated = handle.initialized(controller.signal)
    const result = expect(allocated).rejects.toBe(reason)
    controller.abort(reason)
    await vi.waitFor(() => { expect(t.owner.signal).toHaveBeenCalledWith('SIGKILL') })
    t.settle()
    await result
  })

  it('terminates the Job on forged lifecycle and never replays terminal input', async () => {
    const t = transport()
    const handle = new WindowsJobTerminalHandle(t.launch)
    const failed = expect(handle.initialized()).rejects.toThrow('outside its live session')
    t.stdout.write(terminalFrame({ type: 'data', base64: '' }))
    t.settle()
    await failed
    expect(t.owner.signal).toHaveBeenCalledWith('SIGKILL')
    await expect(handle.write('must not run')).rejects.toThrow('closed')
  })

  it('places the relay executable inside the ordinary Job and carries quotas without altering target environment', async () => {
    const t = transport()
    const launch = vi.fn<typeof launchWindowsJob>(() => t.launch)
    const limits = { activeProcessLimit: 32, cpuRate: 7500, jobMemoryLimitBytes: 4_294_967_296 }
    const running = launchWindowsTerminal({ argv: ['pwsh.exe'], cwd: 'C:\\work', cols: 80, rows: 24, terminalType: 'dumb', graceMs: 100 }, { EXPLICIT: 'target' }, launch, limits)
    const call = launch.mock.calls[0]
    expect(call?.[0]).toMatchObject({ stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } })
    expect(call?.[3]).toEqual(limits)
    const env = call?.[1]
    expect(env?.DSH_SUBPROCESS_RUNNER).toBe('windows-terminal')
    expect(parseWindowsTerminalRequest(env?.[WINDOWS_TERMINAL_REQUEST]).env).toEqual({ EXPLICIT: 'target' })
    t.stdout.write(terminalFrame({ type: 'ready', pid: 123 }))
    const handle = await running
    t.settle()
    await handle.terminate()
  })
})

describe('Windows Job quotas', () => {
  it('validates configuration and wire quotas and requires containment when a quota is configured', () => {
    const limits = { activeProcessLimit: 64, cpuRate: 10_000, jobMemoryLimitBytes: 4_294_967_296 }
    expect(parseWindowsJobLimits(limits)).toEqual(limits)
    expect(parseWindowsStartRequest({ type: 'start', cwd: 'C:\\work', env: {}, limits }).limits).toEqual(limits)
    expect(resolveConfig({ windowsJobLimits: limits }).windowsJobRequired).toBe(true)
    for (const invalid of [
      { activeProcessLimit: 0 }, { cpuRate: 10_001 }, { cpuRate: 1.1 }, { jobMemoryLimitBytes: Infinity }, { unknown: 1 },
    ]) {
      expect(() => parseWindowsJobLimits(invalid)).toThrow()
    }
  })

  it.skipIf(process.platform === 'win32')('refuses ordinary and terminal fallback when native Job enforcement is required', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { windowsJobRequired: true })
    try {
      const service = ctx.subprocess as LocalSubprocessRuntime
      service.internals.platform = 'win32'
      expect(() => service.spawn({ argv: ['never.exe'], cwd: process.cwd(), stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 100 })).toThrow('requires the native Job owner')
      await expect(service.spawnTerminal({ argv: ['never.exe'], cwd: process.cwd(), rows: 24, cols: 80, terminalType: 'dumb', graceMs: 100 })).rejects.toThrow('requires the native Job owner')
    } finally { await fiber.dispose() }
  })
})
