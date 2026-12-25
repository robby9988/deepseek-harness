import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { captureFrameLimit } from '../src/capture-worker-script.ts'
import { resolveDeviceWin32Config } from '../src/config.ts'
import { Win32Worker, type Win32WorkerKind } from '../src/worker-client.ts'

interface Request {
  id: string
  operation: string
  args: JsonValue
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function peer(
  reply: (request: Request, stdout: PassThrough) => void = (request, stdout) => {
    stdout.write(JSON.stringify({ id: request.id, ok: true, value: { operation: request.operation } }) + '\n')
  },
  options: { missingPipe?: 'stdin' | 'stdout'; writeError?: Error; syncWriteError?: Error; failExit?: boolean } = {},
) {
  const requests: Request[] = []
  const started = Promise.withResolvers<undefined>()
  const launches: SubprocessSpawnSpec[] = []
  const handles: (Omit<SubprocessHandle, 'stdout'> & {
    stdout: PassThrough | undefined
    terminate: ReturnType<typeof vi.fn<() => void>>
    waitForExit: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  })[] = []
  const subprocess = {
    resolveExecutable: vi.fn(async (command: string) => command),
    spawn: vi.fn((spec: SubprocessSpawnSpec): SubprocessHandle => {
      launches.push(spec)
      const stdout = new PassThrough()
      const done = Promise.withResolvers<SubprocessOutcome>()
      let stopped = false
      const stdin = new Writable({
        write(chunk: Buffer, _enc, cb) {
          if (options.syncWriteError !== undefined) throw options.syncWriteError
          const parsed: unknown = JSON.parse(chunk.toString('utf8'))
          if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.operation !== 'string' || parsed.args === undefined) {
            cb(new Error('Invalid test request'))
            return
          }
          const req = { id: parsed.id, operation: parsed.operation, args: parsed.args }
          requests.push(req)
          started.resolve(undefined)
          if (options.writeError !== undefined) {
            cb(options.writeError)
            return
          }
          reply(req, stdout)
          cb()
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
        waitForExit: vi.fn(async () => {
          if (options.failExit) return false
          await done.promise.then(() => undefined, () => undefined)
          return true
        }),
      } satisfies SubprocessHandle
      handles.push(handle)
      return handle
    }),
  }
  return { subprocess, requests, started, launches, handles }
}

const workers: Win32Worker[] = []
function makeWorker(mock: ReturnType<typeof peer>, kind: Win32WorkerKind = 'uia', overrides = {}) {
  const w = new Win32Worker(mock.subprocess, resolveDeviceWin32Config(overrides), kind)
  workers.push(w)
  return w
}

afterEach(async () => {
  await Promise.allSettled(workers.splice(0).map(w => w.dispose()))
  vi.useRealTimers()
})

describe('Win32Worker', () => {
  it.each<Win32WorkerKind>(['uia', 'capture', 'input', 'windows'])('builds isolated argv for %s workers', async (kind) => {
    const mock = peer()
    const w = makeWorker(mock, kind)
    await expect(w.request('uia_capabilities', {}, new AbortController().signal)).resolves.toEqual({ operation: 'uia_capabilities' })
    await expect(w.request('uia_capabilities', {}, new AbortController().signal)).resolves.toEqual({ operation: 'uia_capabilities' })
    expect(mock.launches).toHaveLength(1)
    if (kind === 'windows') {
      expect(mock.launches[0]?.argv).toContain('-MTA')
      expect(mock.launches[0]?.env).toEqual({})
    } else {
      expect(mock.launches[0]?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
      expect(mock.launches[0]?.argv.slice(0, 3)).toEqual([process.execPath, '--input-type=module', '--eval'])
    }
    expect(captureFrameLimit(1024)).toBe(4 * Math.ceil(1024 / 3) + 1024)
  })

  it('rejects oversized requests, missing pipes, and malformed worker frames', async () => {
    const mock = peer()
    const w = makeWorker(mock, 'uia', { maxRequestBytes: 1024 })
    await expect(w.request('uia_snapshot', { pad: 'x'.repeat(1100) }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })

    const noStdin = peer(undefined, { missingPipe: 'stdin' })
    await expect(makeWorker(noStdin).request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    const cases: [string, (id: string) => string | Buffer, string][] = [
      ['bad JSON', () => '{bad\n', 'DEVICE_PROTOCOL_ERROR'],
      ['bad UTF-8', () => Buffer.from([0xff, 10]), 'DEVICE_PROTOCOL_ERROR'],
      ['wrong id', () => JSON.stringify({ id: 'other', ok: true, value: {} }) + '\n', 'DEVICE_PROTOCOL_ERROR'],
      ['non-object value', id => JSON.stringify({ id, ok: true, value: [] }) + '\n', 'DEVICE_PROTOCOL_ERROR'],
      ['invalid error envelope', id => JSON.stringify({ id, ok: false, error: {} }) + '\n', 'DEVICE_PROTOCOL_ERROR'],
      ['extra bytes', id => JSON.stringify({ id, ok: true, value: {} }) + '\nextra', 'DEVICE_PROTOCOL_ERROR'],
      ['overflow', () => 'x'.repeat(2048), 'DEVICE_OUTPUT_LIMIT'],
    ]
    for (const [_label, fn, code] of cases) {
      const m = peer((req, stdout) => { stdout.write(fn(req.id)) })
      await expect(makeWorker(m, 'uia', { maxResultBytes: 1024 }).request('uia_capabilities', {}, new AbortController().signal))
        .rejects.toMatchObject({ code })
    }
  })

  it('handles safe-retry errors, unknown mutating outcomes, timeouts, cleanup failures, and disposal', async () => {
    const safeMock = peer((req, stdout) => {
      stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'INPUT_UIPI_BLOCKED', message: 'blocked' } }) + '\n')
    })
    const safeWorker = makeWorker(safeMock, 'input')
    await expect(safeWorker.request('pointer_click', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UIPI_BLOCKED' })
    expect(safeMock.handles[0]?.terminate).not.toHaveBeenCalled()

    const interruptedMock = peer((req, stdout) => {
      stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'INPUT_INTERRUPTED_BY_USER', message: 'esc' } }) + '\n')
    })
    await expect(makeWorker(interruptedMock, 'input').request('pointer_click', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INTERRUPTED_BY_USER' })

    const gracefulMock = peer((req, stdout) => {
      if (req.operation === 'interrupt_input') {
        stdout.write(JSON.stringify({ id: req.id, ok: true, value: { interrupted: true } }) + '\n')
        const pendingTier3 = gracefulMock.requests.find(r => r.operation === 'type_text')
        if (pendingTier3 !== undefined) {
          stdout.write(JSON.stringify({ id: pendingTier3.id, ok: false, error: { code: 'INPUT_INTERRUPTED_BY_USER', message: 'released' } }) + '\n')
        }
      }
    })
    const gracefulWorker = makeWorker(gracefulMock, 'input')
    const gracefulAbort = new AbortController()
    const gracefulPending = gracefulWorker.request('type_text', { text: 'hello' }, gracefulAbort.signal)
    await gracefulMock.started.promise
    gracefulAbort.abort(new Error('epoch change'))
    await expect(gracefulPending).rejects.toMatchObject({ code: 'DEVICE_INTERRUPTED_BY_USER' })
    expect(gracefulMock.requests.map(r => r.operation)).toEqual(['type_text', 'interrupt_input'])
    expect(gracefulMock.handles[0]?.terminate).not.toHaveBeenCalled()

    const gracefulOkMock = peer((req, stdout) => {
      if (req.operation === 'interrupt_input') {
        stdout.write(JSON.stringify({ id: req.id, ok: true, value: { interrupted: true } }) + '\n')
        const pendingTier3 = gracefulOkMock.requests.find(r => r.operation === 'pointer_click')
        if (pendingTier3 !== undefined) {
          stdout.write(JSON.stringify({ id: pendingTier3.id, ok: true, value: { completed: true } }) + '\n')
        }
      }
    })
    const gracefulOkWorker = makeWorker(gracefulOkMock, 'input')
    const gracefulOkAbort = new AbortController()
    const gracefulOkPending = gracefulOkWorker.request('pointer_click', {}, gracefulOkAbort.signal)
    await gracefulOkMock.started.promise
    gracefulOkAbort.abort(new Error('too late'))
    await expect(gracefulOkPending).resolves.toEqual({ completed: true })

    const graceTimeoutMock = peer((req, stdout) => {
      if (req.operation === 'interrupt_input') {
        stdout.write(JSON.stringify({ id: req.id, ok: true, value: { interrupted: true } }) + '\n')
      }
    })
    const graceTimeoutWorker = makeWorker(graceTimeoutMock, 'input')
    const graceTimeoutAbort = new AbortController()
    const graceTimeoutPending = graceTimeoutWorker.request('pointer_drag', {}, graceTimeoutAbort.signal)
    await graceTimeoutMock.started.promise
    graceTimeoutAbort.abort(new Error('hang'))
    await expect(graceTimeoutPending).rejects.toMatchObject({ code: 'DEVICE_OUTCOME_UNKNOWN' })
    expect(graceTimeoutMock.handles[0]?.terminate).toHaveBeenCalled()

    const intWriteFailMock = peer(() => {})
    const intWriteFailWorker = makeWorker(intWriteFailMock, 'input')
    const intWriteFailAbort = new AbortController()
    const intWriteFailPending = intWriteFailWorker.request('key_combo', {}, intWriteFailAbort.signal)
    await intWriteFailMock.started.promise
    intWriteFailMock.handles[0]!.stdin!.write = () => { throw new Error('broken pipe') }
    intWriteFailAbort.abort(new Error('abort'))
    await expect(intWriteFailPending).rejects.toMatchObject({ code: 'DEVICE_OUTCOME_UNKNOWN' })

    const faultIntMock = peer(() => {})
    const faultIntWorker = makeWorker(faultIntMock, 'input')
    const faultIntAbort = new AbortController()
    const faultIntPending = faultIntWorker.request('pointer_scroll', {}, faultIntAbort.signal)
    await faultIntMock.started.promise
    faultIntMock.handles[0]?.stdout?.emit('error', new Error('stdout fault'))
    faultIntAbort.abort(new Error('abort'))
    await expect(faultIntPending).rejects.toMatchObject({ code: 'DEVICE_OUTCOME_UNKNOWN' })

    const maxTextMock = peer()
    const maxTextWorker = new Win32Worker(maxTextMock.subprocess, resolveDeviceWin32Config({}), 'uia', () => 4096)
    workers.push(maxTextWorker)
    await maxTextWorker.request('uia_capabilities', {}, new AbortController().signal)
    const settingsArg = JSON.parse(maxTextMock.launches[0]!.argv[5]!) as { maxTextChars: number }
    expect(settingsArg.maxTextChars).toBe(4096)

    const unknownMock = peer(() => {})
    const unknownWorker = makeWorker(unknownMock, 'uia')
    const abort = new AbortController()
    const pending = unknownWorker.request('uia_invoke', {}, abort.signal)
    await unknownMock.started.promise
    abort.abort(new Error('cancel'))
    await expect(pending).rejects.toMatchObject({ code: 'DEVICE_OUTCOME_UNKNOWN' })
    expect(unknownMock.requests).toHaveLength(1)

    const cleanupMutMock = peer(() => {}, { failExit: true })
    const cleanupMutWorker = makeWorker(cleanupMutMock, 'uia')
    const abort2 = new AbortController()
    const p2 = cleanupMutWorker.request('uia_invoke', {}, abort2.signal)
    await cleanupMutMock.started.promise
    abort2.abort(new Error('cancel'))
    await expect(p2).rejects.toMatchObject({ code: 'DEVICE_CLEANUP_FAILED' })
    await expect(cleanupMutWorker.request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_CLEANUP_FAILED' })
    await expect(cleanupMutWorker.dispose()).rejects.toMatchObject({ code: 'DEVICE_CLEANUP_FAILED' })

    const cleanupReadMock = peer(() => {}, { failExit: true })
    const cleanupReadWorker = makeWorker(cleanupReadMock, 'uia')
    const abort3 = new AbortController()
    const p3 = cleanupReadWorker.request('uia_capabilities', {}, abort3.signal)
    await cleanupReadMock.started.promise
    abort3.abort(new Error('cancel'))
    await expect(p3).rejects.toMatchObject({ code: 'DEVICE_CLEANUP_FAILED' })

    vi.useFakeTimers()
    const timeoutMock = peer(() => {})
    const timeoutWorker = makeWorker(timeoutMock, 'uia', { timeoutMs: 25 })
    const p4 = timeoutWorker.request('uia_capabilities', {}, new AbortController().signal)
    const exp = expect(p4).rejects.toMatchObject({ code: 'DEVICE_TIMEOUT' })
    await timeoutMock.started.promise
    await vi.advanceTimersByTimeAsync(25)
    await exp
    vi.useRealTimers()

    const writeErrMock = peer(undefined, { writeError: new Error('pipe dead') })
    await expect(makeWorker(writeErrMock).request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    const syncErrMock = peer(undefined, { syncWriteError: new Error('sync dead') })
    await expect(makeWorker(syncErrMock).request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    const pipeFailMock = peer()
    const pipeWorker = makeWorker(pipeFailMock)
    await pipeWorker.request('uia_capabilities', {}, new AbortController().signal)
    pipeFailMock.handles[0]?.stdout?.emit('error', new Error('stdout dead'))
    pipeFailMock.handles[0]?.stdin?.emit('error', new Error('stdin dead'))
    await expect(pipeWorker.request('uia_capabilities', {}, new AbortController().signal))
      .resolves.toEqual({ operation: 'uia_capabilities' })

    const utf8Mock = peer((req, stdout) => {
      stdout.setEncoding('utf8')
      stdout.write(JSON.stringify({ id: req.id, ok: true, value: { title: '中文' } }) + '\n')
    })
    await expect(makeWorker(utf8Mock).request('uia_capabilities', {}, new AbortController().signal))
      .resolves.toEqual({ title: '中文' })

    const disposed = makeWorker(peer())
    await disposed.dispose()
    await expect(disposed.request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_DISPOSED' })

    const readAbortMock = peer(() => {})
    const readAbortWorker = makeWorker(readAbortMock)
    const readAbort = new AbortController()
    const readErr = new Error('read cancelled')
    const p5 = readAbortWorker.request('uia_capabilities', {}, readAbort.signal)
    await readAbortMock.started.promise
    readAbort.abort(readErr)
    await expect(p5).rejects.toBe(readErr)

    const rejectSpawnMock = peer()
    rejectSpawnMock.subprocess.resolveExecutable.mockRejectedValueOnce(new Error('not found'))
    await expect(makeWorker(rejectSpawnMock).request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
  })

  it('restarts after unsolicited output', async () => {
    const doneErrMock = peer()
    const doneErrWorker = makeWorker(doneErrMock)
    await doneErrWorker.request('uia_capabilities', {}, new AbortController().signal)
    doneErrMock.handles[0]?.stdout?.write('unsolicited\n')
    await expect(doneErrWorker.request('uia_capabilities', {}, new AbortController().signal))
      .resolves.toEqual({ operation: 'uia_capabilities' })
  })

  it('assembles split JSONL chunks', async () => {
    const partialChunkMock = peer((req, stdout) => {
      const full = JSON.stringify({ id: req.id, ok: true, value: { ok: true } }) + '\n'
      stdout.write(full.slice(0, 5))
      queueMicrotask(() => { stdout.write(full.slice(5)) })
    })
    await expect(makeWorker(partialChunkMock).request('uia_capabilities', {}, new AbortController().signal))
      .resolves.toEqual({ ok: true })
  })

  it('handles crash on start', async () => {
    const faultStartMock = peer()
    let failFirstDone: ((err: Error) => void) | undefined
    faultStartMock.subprocess.spawn.mockImplementationOnce((spec) => {
      const stdout = new PassThrough()
      const stdin = new Writable({ write(_c, _e, cb) { cb() } })
      const done = new Promise<SubprocessOutcome>((_r, reject) => { failFirstDone = reject })
      const terminate = vi.fn(() => { failFirstDone?.(new Error('crash')) })
      const waitForExit = vi.fn(async () => true)
      const handle = {
        stdin, stdout, stderr: undefined, control: undefined, collected: {}, done,
        terminate,
        waitForExit,
      }
      faultStartMock.handles.push(handle)
      void spec
      return handle
    })
    const faultStartWorker = makeWorker(faultStartMock)
    const pFault = faultStartWorker.request('uia_capabilities', {}, new AbortController().signal)
    await new Promise((resolve) => { setImmediate(resolve) })
    failFirstDone?.(new Error('unexpected exit'))
    await expect(pFault).rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
    await faultStartWorker.dispose()
  })

  it('fails immediately when a worker crashes right after spawn', async () => {
    const instantMock = peer()
    instantMock.subprocess.spawn.mockImplementationOnce(() => ({
      stdin: new Writable({ write(_c, _e, cb) { cb() } }),
      stdout: new PassThrough(),
      stderr: undefined,
      control: undefined,
      collected: {},
      done: Promise.reject(new Error('instant crash')),
      terminate: vi.fn(),
      waitForExit: vi.fn(async () => true),
    }))
    const instantWorker = makeWorker(instantMock)
    await expect(instantWorker.request('uia_capabilities', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
    await instantWorker.dispose()
  })

  it('disposes active and queued work cleanly', async () => {
    const queuedMock = peer(() => {})
    const queuedWorker = makeWorker(queuedMock)
    const q1 = queuedWorker.request('uia_capabilities', {}, new AbortController().signal)
    const q2 = queuedWorker.request('uia_capabilities', {}, new AbortController().signal)
    await queuedMock.started.promise
    const d = queuedWorker.dispose()
    await expect(q1).rejects.toMatchObject({ code: 'DEVICE_DISPOSED' })
    await expect(q2).rejects.toMatchObject({ code: 'DEVICE_DISPOSED' })
    await d
  })
})
