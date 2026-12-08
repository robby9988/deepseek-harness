/** Host-owned terminal transport whose relay enters its native Job before creating the shell. */

import { Buffer } from 'node:buffer'
import { release } from 'node:os'
import { PassThrough } from 'node:stream'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessOutcome, SubprocessTerminalActivity, SubprocessTerminalForeground,
  SubprocessTerminalHandle, SubprocessTerminalSignal, SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { ManagedProcessLaunch } from './managed-owner.ts'
import type { WindowsJobLimits } from '@deepseek-ai/dsh-win32-process'
import { launchWindowsJob } from './windows-job.ts'
import { runnerEnvironment, spawnRunnerInvocation } from './runner-launch.ts'
import {
  parseWindowsTerminalEvent, terminalFrame, WindowsTerminalFrames,
  WINDOWS_TERMINAL_REQUEST, WINDOWS_TERMINAL_SELECTION, parseWindowsTerminalRequest,
} from './windows-terminal-protocol.ts'
import type { WindowsTerminalControl } from './windows-terminal-protocol.ts'

/**
 * Reject known pre-ConPTY hosts before any relay, console or shell is created.
 * @param platform - actual local host platform.
 * @param version - operating-system release reported by Node.
 */
export function requireConptyHost(platform: NodeJS.Platform = process.platform, version = release()): void {
  if (platform !== 'win32') return
  const parts = /^(\d+)\.(\d+)\.(\d+)/u.exec(version)
  if (parts === null) return // An unknown future release must use the normal native capability path.
  const major = Number(parts[1])
  const build = Number(parts[3])
  if (major < 10 || (major === 10 && build < 17763)) {
    throw new SubprocessError(
      'subprocess-local: ConPTY requires Windows 10 version 1809 / Windows Server 2019 or later',
      'SUBPROCESS_PTY_UNAVAILABLE',
    )
  }
}

/** A terminal whose readiness and output are private relay events and whose lifetime is the native Job. */
export class WindowsJobTerminalHandle implements SubprocessTerminalHandle {
  readonly output = new PassThrough()
  readonly done: Promise<SubprocessOutcome>
  private readonly outcome = Promise.withResolvers<SubprocessOutcome>()
  private readonly ready = Promise.withResolvers<void>()
  private terminalPid = 0
  private closed = false
  private quiescent = false
  private exitSeen = false
  private protocolEnded = false
  private directEnded = false
  private failure: unknown
  private cleanup: Promise<void> | undefined
  private readonly writes = new Set<Promise<void>>()
  private readonly protocol = new WindowsTerminalFrames()
  private errorTail = ''

  constructor(private readonly launch: ManagedProcessLaunch) {
    this.done = this.outcome.promise
    void this.done.catch(() => {})
    void this.ready.promise.catch(() => {})
    if (launch.stdin === null || launch.stdout === null || launch.stderr === null) throw new Error('Windows terminal relay requires three private pipes')
    launch.stdout.on('data', this.onData)
    launch.stdout.once('end', this.onEnd)
    launch.stdout.on('error', this.fail)
    launch.stderr.on('data', this.onErrorData)
    launch.stderr.on('error', this.fail)
    launch.stdin.on('error', this.fail)
    this.output.on('drain', this.resume)
    void launch.direct.then(() => {
      this.directEnded = true
      this.settleTransportEnd()
    }, this.fail)
  }

  get pid(): number { return this.terminalPid }

  /**
   * Await actual shell creation; abort closes the Job before rejecting readiness.
   * @param signal - terminal-allocation cancellation.
   * @returns this handle after a single ready frame.
   */
  async initialized(signal?: AbortSignal): Promise<this> {
    const cancelled = Promise.withResolvers<never>()
    const abort = (): void => { cancelled.reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      await Promise.race([this.ready.promise, cancelled.promise])
      signal?.throwIfAborted()
      return this
    } catch (error) {
      try { await this.terminate() }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Windows terminal startup and cleanup failed') }
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  private readonly onErrorData = (chunk: Buffer): void => {
    this.errorTail = (this.errorTail + chunk.toString('utf8')).slice(-4096)
  }

  private readonly resume = (): void => { this.launch.stdout?.resume() }

  private readonly onData = (chunk: Buffer): void => {
    if (this.failure !== undefined) return
    try {
      this.protocol.push(chunk, (value) => {
        const event = parseWindowsTerminalEvent(value)
        if (event.type === 'error') throw new Error(event.message)
        if (event.type === 'ready') {
          if (this.terminalPid !== 0 || this.exitSeen) throw new Error('Windows terminal relay repeated readiness')
          this.terminalPid = event.pid
          this.ready.resolve()
          return
        }
        if (this.terminalPid === 0 || this.exitSeen) throw new Error('Windows terminal relay emitted an event outside its live session')
        if (event.type === 'data') {
          if (!this.output.write(Buffer.from(event.base64, 'base64'))) this.launch.stdout?.pause()
          return
        }
        this.exitSeen = true
        this.output.end()
        this.outcome.resolve(event.outcome)
      })
    } catch (error) { this.fail(error) }
  }

  private readonly onEnd = (): void => {
    this.protocolEnded = true
    try { this.protocol.end() }
    catch (error) { this.fail(error); return }
    this.settleTransportEnd()
  }

  private settleTransportEnd(): void {
    if (!this.directEnded || !this.protocolEnded || this.exitSeen) return
    this.fail(new Error(`Windows terminal relay ended without a shell exit result${this.errorTail.length === 0 ? '' : `: ${this.errorTail}`}`))
  }

  private readonly fail = (error: unknown): void => {
    if (this.failure !== undefined) return
    this.failure = error
    this.ready.reject(error)
    this.outcome.reject(error)
    this.output.end()
    try { this.launch.owner.signal('SIGKILL') }
    catch (_terminationFailed) { this.launch.owner.terminateForHostExit() }
  }

  private async send(command: WindowsTerminalControl): Promise<void> {
    if (this.closed || this.exitSeen || this.failure !== undefined) return Promise.reject(new Error('Windows terminal is closed'))
    const frame = terminalFrame(command)
    const input = this.launch.stdin
    if (input === null) return Promise.reject(new Error('Windows terminal input is unavailable'))
    const pending = new Promise<void>((resolve, reject) => {
      input.write(frame, (error?: Error | null) => { if (error !== undefined && error !== null) reject(error); else resolve() })
    })
    this.writes.add(pending)
    void pending.finally(() => { this.writes.delete(pending) }).catch(() => {})
    return pending
  }

  write(data: string): Promise<void> { return this.send({ type: 'write', data }) }
  resize(cols: number, rows: number): Promise<void> { return this.send({ type: 'resize', cols, rows }) }
  inspectForeground(): Promise<SubprocessTerminalForeground | undefined> {
    return Promise.resolve(this.closed || this.exitSeen ? undefined : { processGroupId: this.pid, inputWaiting: false })
  }
  inspectActivity(): Promise<SubprocessTerminalActivity> {
    return Promise.resolve({ state: this.quiescent ? 'idle' : 'unknown', revision: 0 })
  }
  async signalForeground(signal: SubprocessTerminalSignal): Promise<number> {
    if (this.closed || this.exitSeen || this.failure !== undefined) throw new Error('Windows terminal is closed')
    if (signal === 'SIGINT') await this.write('\x03')
    else if (signal === 'SIGTERM') this.launch.owner.signal('SIGTERM')
    else throw new Error(`signal ${signal} is unsupported for this Windows terminal; terminate the session to stop its Job`)
    return this.pid
  }

  terminate(): Promise<void> {
    if (this.cleanup !== undefined) return this.cleanup
    this.closed = true
    this.launch.owner.signal('SIGKILL')
    const cleanup = this.launch.owner.waitForExit().then(async () => {
      this.launch.stdin?.destroy()
      await Promise.allSettled([...this.writes, this.launch.direct])
      this.launch.stdout?.off('data', this.onData)
      this.launch.stdout?.off('end', this.onEnd)
      this.launch.stdout?.off('error', this.fail)
      this.launch.stderr?.off('data', this.onErrorData)
      this.launch.stderr?.off('error', this.fail)
      this.launch.stdin?.off('error', this.fail)
      this.launch.stdout?.destroy()
      this.launch.stderr?.destroy()
      this.output.off('drain', this.resume)
      this.output.end()
      this.quiescent = true
      if (!this.exitSeen && this.failure === undefined) {
        this.ready.reject(new Error('Windows terminal allocation was cancelled'))
        this.outcome.resolve({ exitCode: null, signal: 'SIGKILL' })
      }
    })
    this.cleanup = cleanup
    void cleanup.catch(() => { this.cleanup = undefined })
    return cleanup
  }

  /** Final synchronous cleanup closes the isolated runner and its kill-on-close Job. */
  terminateForHostExit(): void { this.launch.owner.terminateForHostExit() }
}

/**
 * Start a ConPTY relay inside an already assigned Job, preserving the scrubbed target environment.
 * @param spec - terminal request and allocation cancellation.
 * @param targetEnv - complete, scrubbed terminal environment.
 * @param launch - ordinary Job transport, replaceable in protocol tests.
 * @param limits - optional native Job quotas, applied before the relay starts.
 * @param onCreated - synchronous provider ownership before readiness can suspend allocation.
 * @returns a terminal only after the child shell has been created.
 */
export async function launchWindowsTerminal(
  spec: SubprocessTerminalSpawnSpec,
  targetEnv: Record<string, string>,
  launch: typeof launchWindowsJob = launchWindowsJob,
  limits?: WindowsJobLimits,
  onCreated?: (handle: WindowsJobTerminalHandle) => void,
): Promise<WindowsJobTerminalHandle> {
  const invocation = spawnRunnerInvocation()
  const request = JSON.stringify({ env: targetEnv, rows: spec.rows, cols: spec.cols, terminalType: spec.terminalType })
  parseWindowsTerminalRequest(request)
  const env: NodeJS.ProcessEnv = {
    ...runnerEnvironment(WINDOWS_TERMINAL_SELECTION, invocation),
    [WINDOWS_TERMINAL_REQUEST]: request,
  }
  const complete = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const process = launch({
    argv: [...invocation, '--', ...spec.argv], cwd: spec.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: spec.graceMs,
  }, complete, {}, limits)
  let handle: WindowsJobTerminalHandle
  try { handle = new WindowsJobTerminalHandle(process) }
  catch (error) {
    process.owner.signal('SIGKILL')
    await process.owner.waitForExit()
    throw new SubprocessError('subprocess-local: Windows terminal transport initialization failed', 'SUBPROCESS_RUNNER_FAILED', { cause: error })
  }
  try { onCreated?.(handle) }
  catch (error) {
    await handle.terminate()
    throw error
  }
  return handle.initialized(spec.signal)
}
