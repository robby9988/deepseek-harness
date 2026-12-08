import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { desktopConfig, resolveDesktopConfig } from '../src/config.ts'
import { DesktopWorker } from '../src/worker-client.ts'
import { buildHtmlClipboard } from '../src/clipboard.ts'
import { captureFrameLimit } from '../src/capture-script.ts'

interface Request {
  id: string
  operation: string
  args: JsonValue
}

interface PeerOptions {
  nativeUia?: boolean
  missingPipe?: 'stdin' | 'stdout'
  bootstrapError?: Error
  requestWriteError?: Error
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function peer(reply: (request: Request, stdout: PassThrough) => void = (request, stdout) => {
  stdout.write(JSON.stringify({ id: request.id, ok: true, value: { operation: request.operation } }) + '\n')
}, options: PeerOptions = {}) {
  const requests: Request[] = []
  const started = Promise.withResolvers<undefined>()
  const handles: (SubprocessHandle & {
    terminate: ReturnType<typeof vi.fn<() => void>>
    waitForExit: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  })[] = []
  const launches: SubprocessSpawnSpec[] = []
  const programs: string[] = []
  const subprocess = {
    resolveExecutable: vi.fn(async (command: string) => command),
    spawn: vi.fn((spec: SubprocessSpawnSpec): SubprocessHandle => {
      launches.push(spec)
      const stdout = new PassThrough()
      const done = Promise.withResolvers<SubprocessOutcome>()
      let initialized = options.nativeUia === true
      let stopped = false
      const stdin = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          if (!initialized) {
            initialized = true
            programs.push(Buffer.from(chunk.toString().trim(), 'base64').toString('utf8'))
            if (options.bootstrapError !== undefined) done.reject(options.bootstrapError)
          } else {
            const parsed: unknown = JSON.parse(chunk.toString())
            if (!isRecord(parsed)
              || typeof parsed.id !== 'string' || typeof parsed.operation !== 'string' || parsed.args === undefined) {
              callback(new Error('Invalid test request'))
              return
            }
            const request = { id: parsed.id, operation: parsed.operation, args: parsed.args }
            requests.push(request)
            started.resolve(undefined)
            if (options.requestWriteError !== undefined) {
              callback(options.requestWriteError)
              return
            }
            reply(request, stdout)
          }
          callback()
        },
      })
      const handle = {
        stdin: options.missingPipe === 'stdin' ? undefined : stdin,
        stdout: options.missingPipe === 'stdout' ? undefined : stdout,
        stderr: undefined, control: undefined, collected: {}, done: done.promise,
        terminate: vi.fn(() => {
          if (stopped) return
          stopped = true
          stdin.destroy()
          stdout.end()
          done.resolve({ exitCode: null, signal: 'SIGTERM' })
        }),
        waitForExit: vi.fn(async () => { await done.promise.then(() => undefined, () => undefined); return true }),
      } satisfies SubprocessHandle
      handles.push(handle)
      return handle
    }),
  }
  return { subprocess, requests, started, handles, launches, programs }
}

const workers: DesktopWorker[] = []
function worker(mock: ReturnType<typeof peer>, overrides = {}, kind: 'office' | 'uia' | 'uia-powershell' | 'capture' = 'office') {
  const result = new DesktopWorker(mock.subprocess, resolveDesktopConfig(overrides), kind)
  workers.push(result)
  return result
}

afterEach(async () => {
  await Promise.all(workers.splice(0).map(item => item.dispose()))
  vi.useRealTimers()
})

describe('desktop worker', () => {
  it('uses a separate Node capture worker and accepts complete base64 frames beyond the Office limit', async () => {
    const pngBase64 = Buffer.alloc(1_024).toString('base64')
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: true, value: { pngBase64 } }) + '\n')
    }, { nativeUia: true })
    const desktop = worker(mock, { maxResultBytes: 1_024, capture: { enabled: true, maxImageBytes: 1_024 } }, 'capture')
    await expect(desktop.request('capture_window', { windowHandle: '123', processId: 456 }, new AbortController().signal))
      .resolves.toEqual({ pngBase64 })
    expect(mock.launches[0]?.argv[4]).toMatch(/capture\.(?:js|ts)$/u)
    expect(JSON.parse(mock.launches[0]?.argv[5] ?? '')).toMatchObject({
      maxResultBytes: captureFrameLimit(1_024), capture: { enabled: true, maxImageBytes: 1_024 },
    })
    expect(mock.launches[0]?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
    expect(mock.programs).toEqual([])
  })

  it('enforces the complete capture frame budget and joins an overproducing worker', async () => {
    const mock = peer((_request, stdout) => { stdout.write('x'.repeat(captureFrameLimit(1_024) + 1)) }, { nativeUia: true })
    const desktop = worker(mock, { capture: { enabled: true, maxImageBytes: 1_024 } }, 'capture')
    await expect(desktop.request('capture_window', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' })
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledOnce()
    expect(mock.requests).toHaveLength(1)
  })

  it('cancels capture without an unknown write outcome or replay', async () => {
    const mock = peer(() => {}, { nativeUia: true })
    const desktop = worker(mock, {}, 'capture')
    const controller = new AbortController()
    const reason = new Error('cancel capture')
    const pending = desktop.request('capture_window', {}, controller.signal)
    await mock.started.promise
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledOnce()
    expect(mock.requests).toHaveLength(1)
  })
  it('starts a separate host Node helper and keeps UIA inputs out of its program and argv', async () => {
    const mock = peer(undefined, { nativeUia: true })
    const desktop = worker(mock, { uia: { enabled: true }, enableMutations: true }, 'uia')
    const value = "'; process.exit(9); //中文😀"
    await desktop.request('uia_snapshot', { windowHandle: '0x123' }, new AbortController().signal)
    await desktop.request('uia_set_value', { snapshotId: 'snapshot-1', elementId: 'element-1', value }, new AbortController().signal)
    expect(mock.subprocess.spawn).toHaveBeenCalledTimes(1)
    expect(mock.subprocess.resolveExecutable).toHaveBeenCalledWith(process.execPath, { ELECTRON_RUN_AS_NODE: '1' }, expect.any(AbortSignal))
    const launch = mock.launches[0]
    expect(launch?.argv.slice(0, 3)).toEqual([process.execPath, '--input-type=module', '--eval'])
    expect(launch?.argv[3]).toContain('new module.UiaSession')
    expect(launch?.argv[4]).toMatch(/uia\.(?:js|ts)$/u)
    expect(JSON.parse(launch?.argv[5] ?? '')).toMatchObject({ uia: { enabled: true }, enableMutations: true })
    expect(launch?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
    expect(launch?.argv.join(' ')).not.toContain(value)
    expect(mock.programs).toEqual([])
    expect(mock.requests.map(request => request.operation)).toEqual(['uia_snapshot', 'uia_set_value'])
    expect(mock.requests[1]?.args).toEqual({ snapshotId: 'snapshot-1', elementId: 'element-1', value })
    await desktop.dispose()
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('starts PowerShell UIA in a separate MTA worker with fixed encoded settings', async () => {
    const mock = peer()
    const config = { uia: { enabled: true, backend: 'powershell' as const, maxNodes: 8 }, enableMutations: true }
    const desktop = worker(mock, config, 'uia-powershell')
    const value = "'; exit 9; #中文😀"
    await desktop.request('uia_snapshot', {}, new AbortController().signal)
    await desktop.request('uia_set_value', { snapshotId: 'snapshot-1', elementId: 'element-1', value }, new AbortController().signal)
    expect(mock.subprocess.spawn).toHaveBeenCalledTimes(1)
    expect(mock.subprocess.resolveExecutable).toHaveBeenCalledWith('powershell.exe', {}, expect.any(AbortSignal))
    const launch = mock.launches[0]
    expect(launch?.argv.slice(0, 6)).toEqual(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-EncodedCommand'])
    expect(launch?.env).toEqual({})
    const bootstrap = Buffer.from(launch?.argv[6] ?? '', 'base64').toString('utf16le')
    expect(bootstrap).toContain('InputEncoding=New-Object Text.UTF8Encoding($false,$true)')
    const source = mock.programs[0] ?? ''
    const encodedSettings = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/u.exec(source)?.[1]
    expect(encodedSettings).toBeDefined()
    expect(JSON.parse(Buffer.from(encodedSettings ?? '', 'base64').toString('utf8'))).toEqual({
      uia: resolveDesktopConfig(config).uia, maxTextChars: 32_768,
      maxRequestBytes: 262_144, maxResultBytes: 262_144, enableMutations: true,
    })
    expect(source).not.toContain(value)
    expect(launch?.argv.join(' ')).not.toContain(value)
    expect(mock.requests.map(request => request.operation)).toEqual(['uia_snapshot', 'uia_set_value'])
    expect(mock.requests[1]?.args).toEqual({ snapshotId: 'snapshot-1', elementId: 'element-1', value })
    await desktop.dispose()
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it.each(['WINDOWS_DESKTOP_STALE_ELEMENT', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'] as const)('preserves a UIA rejection before mutation: %s', async (code) => {
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code, message: 'Capture the controls again.' } }) + '\n')
    }, { nativeUia: true })
    await expect(worker(mock, {}, 'uia').request('uia_invoke', {}, new AbortController().signal))
      .rejects.toMatchObject({ code })
    expect(mock.handles[0]?.terminate).not.toHaveBeenCalled()
    expect(mock.requests).toHaveLength(1)
  })

  it.each((['uia', 'uia-powershell'] as const).flatMap(kind =>
    (['uia_invoke', 'uia_set_value'] as const).map(operation => ({ kind, operation })),
  ))('does not retry an interrupted $kind $operation action', async ({ kind, operation }) => {
    const mock = peer(() => {}, { nativeUia: kind === 'uia' })
    const controller = new AbortController()
    const desktop = worker(mock, {}, kind)
    const rejected = expect(desktop.request(operation, {}, controller.signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN' })
    await mock.started.promise
    controller.abort(new Error('Stop this action'))
    await rejected
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it.each(['WINDOWS_DESKTOP_UNAVAILABLE', 'WINDOWS_DESKTOP_TIMEOUT', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'] as const)('joins an unusable UIA helper after %s', async (code) => {
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code, message: 'The native helper cannot continue.' } }) + '\n')
    }, { nativeUia: true })
    await expect(worker(mock, {}, 'uia').request('uia_snapshot', {}, new AbortController().signal)).rejects.toMatchObject({ code })
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('reports access denial while reading without claiming an action completed', async () => {
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code: 'WINDOWS_DESKTOP_ACCESS_DENIED', message: 'The target has a higher integrity level.' } }) + '\n')
    }, { nativeUia: true })
    await expect(worker(mock, {}, 'uia').request('uia_snapshot', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_ACCESS_DENIED' })
  })
  it('reuses one STA worker and transmits input as JSON instead of command text', async () => {
    const mock = peer()
    const desktop = worker(mock)
    const text = "'; Stop-Process -Name EXCEL; #中文😀"
    await desktop.request('system_query', { query: text }, new AbortController().signal)
    await desktop.request('system_query', { query: 'processes' }, new AbortController().signal)
    expect(mock.subprocess.spawn).toHaveBeenCalledTimes(1)
    expect(mock.requests[0]?.args).toEqual({ query: text })
    expect(mock.launches[0]?.argv).toContain('-STA')
    expect(mock.launches[0]?.argv.join(' ')).not.toContain(text)
    expect(mock.launches[0]?.env).toEqual({})
    expect(mock.programs[0]).toContain('Get-ActiveOffice')
    await desktop.dispose()
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch already cancelled or oversized input', async () => {
    const mock = peer()
    const desktop = worker(mock, { maxRequestBytes: 1024 })
    const cancelled = AbortSignal.abort(new Error('cancelled'))
    await expect(desktop.request('capabilities', {}, cancelled)).rejects.toThrow('cancelled')
    await expect(desktop.request('system_query', { query: '中'.repeat(400) }, new AbortController().signal)).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_INVALID_ARGS' })
    expect(mock.subprocess.spawn).not.toHaveBeenCalled()
  })

  it.each(['stdin', 'stdout'] as const)('joins a provider that omits its requested %s pipe', async (missingPipe) => {
    const mock = peer(undefined, { missingPipe })
    const request = worker(mock).request('capabilities', {}, new AbortController().signal)
    await expect(request).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE' })
    await expect(request).rejects.toThrow('protocol streams')
    expect(mock.requests).toEqual([])
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('joins a failed bootstrap without dispatching the request', async () => {
    const cause = new Error('PowerShell failed during initialization')
    const mock = peer(undefined, { bootstrapError: cause })
    await expect(worker(mock).request('capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE', cause })
    expect(mock.requests).toEqual([])
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('reports executable resolution failures without starting a process', async () => {
    const cause = new Error('PowerShell executable was not found')
    const mock = peer()
    mock.subprocess.resolveExecutable.mockRejectedValueOnce(cause)
    await expect(worker(mock).request('capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE', cause })
    expect(mock.subprocess.spawn).not.toHaveBeenCalled()
  })

  it('terminates a timed-out worker, waits for exit, and restarts without retrying the operation', async () => {
    vi.useFakeTimers()
    let shouldReply = false
    const mock = peer((request, stdout) => {
      if (shouldReply) stdout.write(JSON.stringify({ id: request.id, ok: true, value: { excel: false } }) + '\n')
    })
    const desktop = worker(mock, { timeoutMs: 30 })
    const pending = desktop.request('system_query', { query: 'processes' }, new AbortController().signal)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_TIMEOUT' })
    await mock.started.promise
    await vi.advanceTimersByTimeAsync(30)
    await rejected
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
    shouldReply = true
    await expect(desktop.request('capabilities', {}, new AbortController().signal)).resolves.toEqual({ excel: false })
    expect(mock.requests.map(item => item.operation)).toEqual(['system_query', 'capabilities'])
    expect(mock.handles).toHaveLength(2)
  })

  it('reports an unknown mutation outcome after cancellation and does not replay it', async () => {
    const mock = peer(() => {})
    const desktop = worker(mock)
    const controller = new AbortController()
    const pending = desktop.request('excel_write', { documentId: 'selected' }, controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN' })
    await mock.started.promise
    controller.abort(new Error('stop'))
    await rejected
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('preserves read cancellation after confirming the worker exit', async () => {
    const mock = peer(() => {})
    const desktop = worker(mock)
    const controller = new AbortController()
    const cause = new Error('Stop this read')
    const pending = desktop.request('system_query', { query: 'hardware' }, controller.signal)
    const rejected = expect(pending).rejects.toBe(cause)
    await mock.started.promise
    controller.abort(cause)
    await rejected
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('reports failed read cleanup and blocks later work instead of claiming cancellation completed', async () => {
    const mock = peer(() => {})
    const desktop = new DesktopWorker(mock.subprocess, resolveDesktopConfig({}))
    const controller = new AbortController()
    const pending = desktop.request('system_query', { query: 'processes' }, controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
    await mock.started.promise
    const handle = mock.handles[0]
    if (handle === undefined) throw new Error('The read did not start its worker')
    handle.waitForExit.mockResolvedValueOnce(false)
    controller.abort(new Error('Stop this read'))
    await rejected
    await expect(desktop.request('capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
    await expect(desktop.dispose()).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_CLEANUP_FAILED' })
    expect(mock.requests).toHaveLength(1)
    expect(handle.terminate).toHaveBeenCalledTimes(1)
    expect(handle.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch a queued request cancelled while another call is running', async () => {
    let respond: (() => void) | undefined
    const mock = peer((request, stdout) => {
      respond = () => { stdout.write(JSON.stringify({ id: request.id, ok: true, value: {} }) + '\n') }
    })
    const desktop = worker(mock)
    const first = desktop.request('capabilities', {}, new AbortController().signal)
    await mock.started.promise
    const controller = new AbortController()
    const second = desktop.request('system_query', { query: 'hardware' }, controller.signal)
    const rejected = expect(second).rejects.toThrow('queued cancellation')
    controller.abort(new Error('queued cancellation'))
    respond?.()
    await first
    await rejected
    expect(mock.requests).toHaveLength(1)
  })

  it.each([
    ['malformed JSON', () => '{broken}\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['unexpected byte-order mark', (id: string) => '\uFEFF' + JSON.stringify({ id, ok: true, value: {} }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['non-object envelope', () => 'null\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['wrong request id', () => JSON.stringify({ id: 'other', ok: true, value: {} }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['invalid status', (id: string) => JSON.stringify({ id, ok: 'true', value: {} }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['non-object result', (id: string) => JSON.stringify({ id, ok: true, value: [] }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['unbounded output', () => '中'.repeat(400), 'WINDOWS_DESKTOP_OUTPUT_LIMIT'],
    ['extra output', (id: string) => JSON.stringify({ id, ok: true, value: {} }) + '\nextra', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['invalid error', (id: string) => JSON.stringify({ id, ok: false, error: {} }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['non-object error', (id: string) => JSON.stringify({ id, ok: false, error: null }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['unknown error code', (id: string) => JSON.stringify({ id, ok: false, error: { code: 'FOREIGN', message: 'bad' } }) + '\n', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['remote output limit', (id: string) => JSON.stringify({ id, ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message: 'Result was too large.' } }) + '\n', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'],
  ])('rejects %s and stops the worker', async (_label, output, code) => {
    const mock = peer((request, stdout) => { stdout.write(output(request.id)) })
    const desktop = worker(mock, { maxResultBytes: 1024 })
    await expect(desktop.request('capabilities', {}, new AbortController().signal)).rejects.toMatchObject({ code })
    expect(mock.handles[0]?.terminate).toHaveBeenCalled()
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('assembles split UTF-8 responses without losing Chinese text or emoji', async () => {
    const mock = peer((request, stdout) => {
      const bytes = Buffer.from(JSON.stringify({ id: request.id, ok: true, value: { title: '中文😀' } }) + '\r\n')
      for (const byte of bytes) stdout.write(Buffer.from([byte]))
    })
    await expect(worker(mock).request('system_query', { query: 'foreground' }, new AbortController().signal)).resolves.toEqual({ title: '中文😀' })
  })

  it.each([
    ['system_query', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['excel_write', 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN'],
  ] as const)('rejects invalid UTF-8 in a %s reply, joins the worker, and never replays it', async (operation, code) => {
    const mock = peer((request, stdout) => {
      if (request.operation === 'capabilities') {
        stdout.write(JSON.stringify({ id: request.id, ok: true, value: { title: '中文😀\uFFFD' } }) + '\n')
        return
      }
      stdout.write(Buffer.concat([
        Buffer.from(JSON.stringify({ id: request.id, ok: true, value: { title: '' } }).slice(0, -3)),
        Buffer.from([0xff]),
        Buffer.from('"}}\n'),
      ]))
    })
    const desktop = worker(mock)
    const pending = desktop.request(operation, {}, new AbortController().signal)
    await expect(pending).rejects.toMatchObject({ code })
    if (operation === 'excel_write') {
      await expect(pending).rejects.toMatchObject({ cause: { code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' } })
    }
    expect(mock.requests.map(item => item.operation)).toEqual([operation])
    expect(mock.handles[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)

    await expect(desktop.request('capabilities', {}, new AbortController().signal))
      .resolves.toEqual({ title: '中文😀\uFFFD' })
    expect(mock.handles).toHaveLength(2)
    expect(mock.requests.map(item => item.operation)).toEqual([operation, 'capabilities'])
  })

  it('accepts a provider that decodes its output stream as UTF-8', async () => {
    const mock = peer((request, stdout) => {
      stdout.setEncoding('utf8')
      stdout.write(JSON.stringify({ id: request.id, ok: true, value: { title: '中文😀' } }) + '\n')
    })
    await expect(worker(mock).request('system_query', { query: 'foreground' }, new AbortController().signal))
      .resolves.toEqual({ title: '中文😀' })
  })

  it('joins an idle worker with a failed output pipe before replacing it', async () => {
    const mock = peer()
    const desktop = worker(mock)
    await desktop.request('capabilities', {}, new AbortController().signal)
    const first = mock.handles[0]
    if (first?.stdout === undefined) throw new Error('The worker did not expose its output pipe')
    first.stdout.emit('error', new Error('The output pipe closed unexpectedly'))
    await expect(desktop.request('system_query', { query: 'processes' }, new AbortController().signal))
      .resolves.toEqual({ operation: 'system_query' })
    expect(first.terminate).toHaveBeenCalledTimes(1)
    expect(first.waitForExit).toHaveBeenCalledTimes(1)
    expect(mock.subprocess.spawn).toHaveBeenCalledTimes(2)
    expect(mock.requests.map(item => item.operation)).toEqual(['capabilities', 'system_query'])
  })

  it('settles an asynchronous pipe-write error and joins the failed worker', async () => {
    const cause = new Error('The input pipe closed unexpectedly')
    const mock = peer(undefined, { requestWriteError: cause })
    const desktop = worker(mock)
    await expect(desktop.request('system_query', { query: 'processes' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE', cause })
    await desktop.dispose()
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.waitForExit).toHaveBeenCalledTimes(1)
  })

  it.each(['WINDOWS_DESKTOP_NOT_RUNNING', 'WINDOWS_DESKTOP_STALE_DOCUMENT', 'WINDOWS_DESKTOP_INVALID_ARGS', 'WINDOWS_DESKTOP_OPERATION_FAILED'])('preserves the structured %s failure', async (code) => {
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code, message: 'Inspect the Office window.' } }) + '\n')
    })
    const desktop = worker(mock)
    await expect(desktop.request('excel_read', {}, new AbortController().signal)).rejects.toMatchObject({ code, message: 'Inspect the Office window.' })
    expect(mock.handles[0]?.terminate).not.toHaveBeenCalled()
  })

  it.each(['WINDOWS_DESKTOP_NOT_RUNNING', 'WINDOWS_DESKTOP_STALE_DOCUMENT', 'WINDOWS_DESKTOP_INVALID_ARGS'])('preserves a rejected write with %s without inventing an unknown outcome', async (code) => {
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code, message: 'The write was rejected before changing any cells.' } }) + '\n')
    })
    await expect(worker(mock).request('excel_write', {}, new AbortController().signal))
      .rejects.toMatchObject({ code, message: 'The write was rejected before changing any cells.' })
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.terminate).not.toHaveBeenCalled()
  })

  it.each(['excel_write', 'outlook_draft', 'clipboard_write'] as const)('reports an uncertain %s result after a remote operation failure without replaying it', async (operation) => {
    const cause = { code: 'WINDOWS_DESKTOP_OPERATION_FAILED', message: 'A mutation failed after it may have changed the target.' }
    const mock = peer((request, stdout) => {
      stdout.write(JSON.stringify({ id: request.id, ok: false, error: cause }) + '\n')
    })
    await expect(worker(mock).request(operation, {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN', cause })
    expect(mock.requests).toHaveLength(1)
    expect(mock.handles[0]?.terminate).not.toHaveBeenCalled()
  })

  it('rejects requests after disposal without spawning', async () => {
    const mock = peer()
    const desktop = worker(mock)
    await desktop.dispose()
    await expect(desktop.request('capabilities', {}, new AbortController().signal)).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_DISPOSED' })
    expect(mock.handles).toHaveLength(0)
  })
})

describe('desktop configuration and HTML', () => {
  it('keeps capture opt-in with independent frame, image, and first-frame budgets', () => {
    expect(resolveDesktopConfig({}).capture).toEqual({
      enabled: false, timeoutMs: 3_000, maxFramePixels: 16_777_216,
      maxImagePixels: 8_388_608, maxDimension: 8_192, maxImageBytes: 2_097_152,
    })
    for (const key of ['timeoutMs', 'maxFramePixels', 'maxImagePixels', 'maxDimension', 'maxImageBytes']) {
      expect(() => resolveDesktopConfig({ capture: { [key]: 1.5 } })).toThrow('safe integer')
      expect(desktopConfig['~standard'].validate({ capture: { [key]: 0 } })).toHaveProperty('issues')
      expect(desktopConfig['~standard'].validate({ capture: { [key]: 300_000_000 } })).toHaveProperty('issues')
    }
    expect(() => resolveDesktopConfig({ timeoutMs: 1.5 })).toThrow('safe integer')
  })
  it('disables writes by default and rejects invalid budgets or empty executables', () => {
    expect(resolveDesktopConfig({}).enableMutations).toBe(false)
    expect(resolveDesktopConfig({}).uia.backend).toBe('auto')
    expect(resolveDesktopConfig({ uia: { backend: 'native' } }).uia.backend).toBe('native')
    expect(resolveDesktopConfig({ uia: { backend: 'powershell' } }).uia.backend).toBe('powershell')
    expect(desktopConfig['~standard'].validate({ uia: { backend: 'other' } })).toHaveProperty('issues')
    expect(() => resolveDesktopConfig({ executable: ' ' })).toThrow('executable')
    expect(() => resolveDesktopConfig({ executable: 'pwsh\0.exe' })).toThrow('executable')
    expect(() => resolveDesktopConfig({ maxCells: 1.5 })).toThrow('integer')
    expect(() => resolveDesktopConfig({ timeoutMs: 0 })).toThrow()
    expect(() => resolveDesktopConfig({ maxItems: 10001 })).toThrow()
    expect(() => resolveDesktopConfig({ uia: { maxNodes: 100, maxScanNodes: 99 } })).toThrow('maxScanNodes')
    expect(() => resolveDesktopConfig({ uia: { maxDepth: 1.5 } })).toThrow('safe integer')
  })

  it.each(['', '<table><tr><td>中文😀</td></tr></table>', '<p>é</p>'])('places CF_HTML offsets on UTF-8 byte positions for %j', (fragment) => {
    const result = buildHtmlClipboard(fragment)
    const bytes = Buffer.from(result, 'utf8')
    const offset = (name: string) => Number(new RegExp(`${name}:(\\d+)`).exec(result)?.[1])
    expect(bytes.subarray(offset('StartFragment'), offset('EndFragment')).toString('utf8')).toBe(fragment)
    expect(bytes.subarray(offset('StartHTML'), offset('EndHTML')).toString('utf8')).toBe(`<html><body><!--StartFragment-->${fragment}<!--EndFragment--></body></html>`)
    expect(offset('EndHTML')).toBe(bytes.length)
  })
})
