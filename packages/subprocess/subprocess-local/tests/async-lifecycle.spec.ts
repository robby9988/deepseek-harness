import { once } from 'node:events'
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import LocalSubprocessRuntime from '../src/index.ts'
import { bindManagedProcess } from '../src/spawn.ts'
import type { LocalSubprocessHandle } from '../src/spawn.ts'
import { launchWindowsJob } from '../src/windows-job.ts'
import { terminalFrame } from '../src/windows-terminal-protocol.ts'
import type { BoundProcessOwner, ManagedProcessLaunch } from '../src/managed-owner.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
vi.mock('../src/windows-job.ts', () => ({
  probeWindowsJob: () => true,
  launchWindowsJob: vi.fn(),
}))

let root: string
let realOpen: typeof open
let exitListeners = new Set(process.listeners('exit'))
const releases: Array<() => void> = []
const files: FileHandle[] = []
const bindings: LocalSubprocessHandle[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []
interface LaunchFixture {
  stdout: PassThrough
  stderr: PassThrough
  direct: PromiseWithResolvers<SubprocessOutcome>
  exited: PromiseWithResolvers<undefined>
  owner: {
    signal: Mock<BoundProcessOwner['signal']>
    waitForExit: Mock<BoundProcessOwner['waitForExit']>
    terminateForHostExit: Mock<BoundProcessOwner['terminateForHostExit']>
  }
  launch: ManagedProcessLaunch
}
const fixtures: LaunchFixture[] = []

function barrier() {
  const value = Promise.withResolvers<undefined>()
  releases.push(() => { value.resolve(undefined) })
  return value
}

function launchFixture(): LaunchFixture {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const direct = Promise.withResolvers<SubprocessOutcome>()
  const exited = Promise.withResolvers<undefined>()
  const owner = {
    signal: vi.fn<BoundProcessOwner['signal']>(),
    waitForExit: vi.fn<BoundProcessOwner['waitForExit']>(() => exited.promise),
    terminateForHostExit: vi.fn<BoundProcessOwner['terminateForHostExit']>(),
  }
  const launch = { stdin: null, stdout, stderr, direct: direct.promise, owner }
  const fixture = { stdout, stderr, direct, exited, owner, launch }
  fixtures.push(fixture)
  return fixture
}

function request(overrides: Partial<SubprocessSpawnSpec> = {}): SubprocessSpawnSpec {
  return {
    argv: ['fixture'], cwd: root,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 4, spill: { maxBytes: 128 } },
      stderr: { maxBytes: 4, spill: { maxBytes: 128 } },
    },
    graceMs: 1000,
    ...overrides,
  }
}

function bind(fixture = launchFixture(), spec = request(), bufferBytes: number | undefined = 4) {
  const handle = bindManagedProcess(spec, fixture.launch, { spillDir: root }, bufferBytes)
  bindings.push(handle)
  // Every expected rejection is asserted below; retain a handler while a
  // barrier intentionally delays reaching that assertion.
  void handle.done.catch(() => {})
  return { ...fixture, handle }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  exitListeners = new Set(process.listeners('exit'))
  root = await mkdtemp(join(tmpdir(), 'dsh-async-lifecycle-'))
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  realOpen = async (...args) => {
    const handle = await actual.open(...args)
    files.push(handle)
    return handle
  }
  vi.mocked(open).mockReset().mockImplementation(realOpen)
})

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const fixture of fixtures.splice(0)) {
    fixture.stdout.destroy()
    fixture.stderr.destroy()
    fixture.direct.resolve({ exitCode: 0, signal: null })
    fixture.exited.resolve(undefined)
  }
  await Promise.allSettled(bindings.splice(0).map(async (handle) => {
    await handle.stopOutputCollection()
    await handle.done
  }))
  await Promise.allSettled(fibers.splice(0).map(fiber => fiber.dispose()))
  vi.restoreAllMocks()
  for (const file of files.splice(0)) {
    try { await file.close() } catch (_alreadyClosed) { /* A fault-injection case may have closed the real descriptor first. */ }
  }
  for (const listener of process.listeners('exit')) {
    if (!exitListeners.has(listener)) process.off('exit', listener)
  }
  vi.clearAllTimers()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

function holdFileOperation(operation: 'writeFile' | 'close', label?: string) {
  const entered = barrier()
  const opened = barrier()
  const release = barrier()
  vi.mocked(open).mockImplementation(async (...args) => {
    const file = await realOpen(...args)
    if (label === undefined || String(args[0]).endsWith(`-${label}.log`)) {
      if (operation === 'close') {
        const close = file.close.bind(file)
        vi.spyOn(file, 'close').mockImplementationOnce(async () => {
          entered.resolve(undefined)
          await release.promise
          await close()
        })
      } else {
        const write = file.writeFile.bind(file)
        vi.spyOn(file, 'writeFile').mockImplementationOnce(async (...writeArgs) => {
          entered.resolve(undefined)
          await release.promise
          await write(...writeArgs)
        })
      }
    }
    opened.resolve(undefined)
    return file
  })
  return { entered, opened, release }
}

function failPositiveRead(stream: PassThrough, error: Error): void {
  const read = stream.read.bind(stream)
  vi.spyOn(stream, 'read').mockImplementation((size?: number) => {
    if (size !== undefined && size > 0) throw error
    const result: unknown = read(size)
    return result
  })
}

describe('asynchronous output lifecycle', () => {
  it('keeps done pending until a complete spill has closed', async () => {
    const held = holdFileOperation('close')
    const value = bind()
    value.stdout.end('abcdefgh')
    value.stderr.end()
    value.direct.resolve({ exitCode: 7, signal: null })
    let settled = false
    void value.handle.done.then(() => { settled = true })
    await held.entered.promise
    expect(settled).toBe(false)
    expect(value.handle.collected.stdout!.readFrom(0).spillPath).toBeUndefined()
    held.release.resolve(undefined)
    await expect(value.handle.done).resolves.toEqual({ exitCode: 7, signal: null })
    expect(await readFile(value.handle.collected.stdout!.readFrom(0).spillPath!, 'utf8')).toBe('abcdefgh')
  })

  it('joins the other stream write before publishing an unexpected read failure', async () => {
    const held = holdFileOperation('writeFile', 'stderr')
    const value = bind()
    const readFailure = new Error('binary source read failed')
    failPositiveRead(value.stdout, readFailure)
    value.stderr.write('abcdefghijkl')
    await held.entered.promise
    const failedStream = once(value.stdout, 'close')
    value.stdout.write('boom')
    await failedStream
    value.direct.resolve({ exitCode: 0, signal: null })
    let settled = false
    void value.handle.done.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(settled).toBe(false)
    held.release.resolve(undefined)
    await expect(value.handle.done).rejects.toBe(readFailure)
    expect(value.handle.collected.stderr!.readFrom(0).spillPath).toBeUndefined()
    expect(await readdir(root)).toEqual([])
  })

  it('keeps completeness independent when only one stream reaches EOF before drain cutoff', async () => {
    const value = bind()
    const stdoutEnded = once(value.stdout, 'end')
    value.stdout.end('abcdefgh')
    value.stderr.write('partial output')
    await stdoutEnded
    value.direct.resolve({ exitCode: 0, signal: null })
    await vi.advanceTimersByTimeAsync(1000)
    await value.handle.done
    expect(await readFile(value.handle.collected.stdout!.readFrom(0).spillPath!, 'utf8')).toBe('abcdefgh')
    expect(value.handle.collected.stderr!.readFrom(0).spillPath).toBeUndefined()
    expect(value.stderr.destroyed).toBe(true)
  })

  it('withdraws an errored stream while retaining the other complete file', async () => {
    const held = holdFileOperation('writeFile', 'stderr')
    const value = bind()
    const stdoutEnded = once(value.stdout, 'end')
    value.stdout.end('abcdefgh')
    value.stderr.write('abcdefghijkl')
    await Promise.all([stdoutEnded, held.entered.promise])
    value.stderr.destroy(new Error('pipe disconnected'))
    value.direct.resolve({ exitCode: 0, signal: null })
    held.release.resolve(undefined)
    await value.handle.done
    expect(await readFile(value.handle.collected.stdout!.readFrom(0).spillPath!, 'utf8')).toBe('abcdefgh')
    expect(value.handle.collected.stderr!.readFrom(0).spillPath).toBeUndefined()
  })

  it('preserves a failed launch reason after joining a held open and cleanup', async () => {
    const opening = barrier()
    const release = barrier()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      opening.resolve(undefined)
      await release.promise
      return realOpen(...args)
    })
    const value = bind()
    value.stdout.write('abcdefghijkl')
    await opening.promise
    const failure = new Error('native launch rejected')
    value.direct.reject(failure)
    let settled = false
    void value.handle.done.catch(() => { settled = true })
    await Promise.resolve(undefined)
    expect(settled).toBe(false)
    release.resolve(undefined)
    await expect(value.handle.done).rejects.toBe(failure)
    expect(value.owner.signal).toHaveBeenCalledWith('SIGTERM', expect.any(Error))
    expect(await readdir(root)).toEqual([])
  })

  it('retains both unexpected stream failures after joining both collectors', async () => {
    const value = bind()
    const failures = [new Error('stdout read'), new Error('stderr read')]
    failPositiveRead(value.stdout, failures[0]!)
    failPositiveRead(value.stderr, failures[1]!)
    value.stdout.end('a')
    value.stderr.end('b')
    value.direct.resolve({ exitCode: 0, signal: null })
    await expect(value.handle.done).rejects.toMatchObject({ errors: failures })
  })

  it('retains a process failure together with an unexpected collector failure', async () => {
    const value = bind()
    const processFailure = new Error('native target failed')
    const readFailure = new Error('stdout read failed')
    failPositiveRead(value.stdout, readFailure)
    const closed = once(value.stdout, 'close')
    value.stdout.write('a')
    await closed
    value.direct.reject(processFailure)
    await expect(value.handle.done).rejects.toMatchObject({ errors: [processFailure, readFailure] })
  })

  it('preserves cancellation while joining a write already in progress', async () => {
    const held = holdFileOperation('writeFile')
    const signal = new AbortController()
    const value = bind(launchFixture(), request({ signal: signal.signal }))
    value.stdout.write('abcdefghijkl')
    await held.entered.promise
    const reason = new Error('caller cancelled')
    signal.abort(reason)
    value.direct.reject(reason)
    expect(value.owner.signal).toHaveBeenCalledWith('SIGTERM', reason)
    let settled = false
    void value.handle.done.catch(() => { settled = true })
    await Promise.resolve(undefined)
    expect(settled).toBe(false)
    held.release.resolve(undefined)
    await expect(value.handle.done).rejects.toBe(reason)
    expect(await readdir(root)).toEqual([])
  })

  it('keeps no-spill collection synchronous and raw pipes caller-owned', async () => {
    const value = bind(launchFixture(), request({
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4 }, stderr: 'pipe' },
    }))
    value.stdout.write('abcdefgh')
    expect(value.handle.collected.stdout!.readFrom(0)).toEqual({ text: 'efgh', nextOffset: 8, lossy: true })
    expect(value.handle.stderr).toBe(value.stderr)
    expect(value.stderr.listenerCount('readable')).toBe(0)
    expect(value.stderr.listenerCount('data')).toBe(0)
    value.stdout.end()
    value.direct.resolve({ exitCode: 0, signal: null })
    await vi.advanceTimersByTimeAsync(1000)
    await value.handle.done
    expect(value.stderr.destroyed).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('retains a failed terminal relay for disposal when its first Job cleanup fails with async spill enabled', async () => {
    const fixture = launchFixture()
    fixture.owner.waitForExit.mockRejectedValueOnce(new Error('Job observation failed'))
    vi.mocked(launchWindowsJob).mockReturnValueOnce({ ...fixture.launch, stdin: new PassThrough() })
    const ctx = new Context()
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { asyncSpill: true, windowsJobLimits: { activeProcessLimit: 4 } })
    fibers.push(fiber)
    const runtime = ctx.subprocess as LocalSubprocessRuntime
    runtime.internals = { platform: 'win32', spillDir: root }
    const allocating = runtime.spawnTerminal({
      argv: ['pwsh.exe'], cwd: root, cols: 80, rows: 24, terminalType: 'dumb', graceMs: 100,
      signal: new AbortController().signal,
    })
    fixture.stdout.write(terminalFrame({ type: 'ready', pid: 123 }))
    const terminal = await allocating
    expect(vi.mocked(launchWindowsJob).mock.calls.at(-1)?.[3]).toEqual({ activeProcessLimit: 4 })
    fixture.stdout.write(terminalFrame({ type: 'error', message: 'relay failed' }))
    await expect(terminal.done).rejects.toThrow('relay failed')
    expect(fixture.owner.waitForExit).toHaveBeenCalledOnce()
    fixture.direct.resolve({ exitCode: 1, signal: null })
    fixture.exited.resolve(undefined)
    await fiber.dispose()
    expect(fixture.owner.waitForExit).toHaveBeenCalledTimes(2)
    expect(fixture.stdout.destroyed).toBe(true)
  })

  it.each(['writeFile', 'close'] as const)('joins a held %s after owner failure without awaiting a stuck direct result', async (operation) => {
    const held = holdFileOperation(operation)
    const fixture = launchFixture()
    const failure = new Error('owner cannot be observed')
    fixture.owner.waitForExit.mockRejectedValue(failure)
    const forced = barrier()
    fixture.owner.terminateForHostExit.mockImplementation(() => { forced.resolve(undefined) })
    vi.mocked(launchWindowsJob).mockReturnValueOnce(fixture.launch)
    const ctx = new Context()
    const logged = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { asyncSpill: true, asyncSpillBufferBytes: 4 })
    fibers.push(fiber)
    const runtime = ctx.subprocess as LocalSubprocessRuntime
    runtime.internals = { platform: 'win32', spillDir: root }
    const handle = runtime.spawn(request()) as LocalSubprocessHandle
    bindings.push(handle)
    let directSettled = false
    void handle.done.then(() => { directSettled = true }, () => { directSettled = true })
    fixture.stdout.write('abcdefghijkl')
    // A held close is reached by stopOutputCollection, whereas a held write
    // must be in progress before asking disposal to stop collection.
    if (operation === 'writeFile') await held.entered.promise
    else await held.opened.promise
    let disposed = false
    const disposal = fiber.dispose().then(() => { disposed = true })
    await Promise.all([forced.promise, held.entered.promise])
    expect(disposed).toBe(false)
    expect(directSettled).toBe(false)
    held.release.resolve(undefined)
    await disposal
    expect(directSettled).toBe(false)
    expect(logged).toHaveBeenCalledWith(failure)
    expect(await readdir(root)).toEqual([])
  })

  it('joins the surviving writer and retains owner and collector failures even if final termination throws', async () => {
    const held = holdFileOperation('writeFile', 'stderr')
    const fixture = launchFixture()
    const ownerFailure = new Error('owner observation failed')
    const readFailure = new Error('stdout read failed')
    fixture.owner.waitForExit.mockRejectedValue(ownerFailure)
    const forced = barrier()
    fixture.owner.terminateForHostExit.mockImplementation(() => {
      forced.resolve(undefined)
      throw new Error('owner termination failed')
    })
    vi.mocked(launchWindowsJob).mockReturnValueOnce(fixture.launch)
    const ctx = new Context()
    const logged = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { asyncSpill: true, asyncSpillBufferBytes: 4 })
    fibers.push(fiber)
    const runtime = ctx.subprocess as LocalSubprocessRuntime
    runtime.internals = { platform: 'win32', spillDir: root }
    const handle = runtime.spawn(request()) as LocalSubprocessHandle
    bindings.push(handle)
    failPositiveRead(fixture.stdout, readFailure)
    const stdoutClosed = once(fixture.stdout, 'close')
    fixture.stdout.write('a')
    fixture.stderr.write('abcdefghijkl')
    await Promise.all([stdoutClosed, held.entered.promise])
    let disposed = false
    const disposing = fiber.dispose().then(() => { disposed = true })
    await forced.promise
    expect(disposed).toBe(false)
    held.release.resolve(undefined)
    await disposing
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ errors: [ownerFailure, readFailure] }))
    expect(await readdir(root)).toEqual([])
  })
})
