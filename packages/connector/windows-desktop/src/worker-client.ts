/** Serialized, bounded JSON requests to independent Office or UIA helper processes. */
import { randomUUID } from 'node:crypto'
import type { Writable } from 'node:stream'
import { TextDecoder } from 'node:util'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { WindowsDesktopError } from './error.ts'
import { WINDOWS_DESKTOP_SCRIPT } from './script.ts'
import { WINDOWS_UIA_SCRIPT } from './uia-script.ts'
import { WINDOWS_UIA_POWERSHELL_SCRIPT } from './uia-powershell-script.ts'
import { WINDOWS_NATIVE_READ_SCRIPT } from './native-read-script.ts'
import { captureFrameLimit, WINDOWS_CAPTURE_SCRIPT } from './capture-script.ts'
import type { DesktopConfig, DesktopOperation } from './types.ts'

// The script travels over stdin so it cannot exceed Windows' command-line limit.
/**
 * Start the JSONL worker with UTF-8 streams and no PowerShell progress records.
 * @param strictInput - Whether to reject malformed UTF-8 in the UIA protocol.
 * @returns The bootstrap program passed to PowerShell.
 */
export function desktopWorkerBootstrap(strictInput: boolean): string {
  return `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false,${strictInput ? '$true' : '$false'}); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))`
}

interface PendingReply {
  id: string
  resolve(value: Record<string, JsonValue>): void
  reject(error: unknown): void
}

interface WorkerProcess {
  process: SubprocessHandle
  buffer: Buffer
  pending: PendingReply | undefined
  fault: WindowsDesktopError | undefined
  closing: Promise<void> | undefined
}

interface LiveWorker extends WorkerProcess {
  input: Writable
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function remoteError(value: Record<string, JsonValue>): WindowsDesktopError {
  if (!isRecord(value.error) || typeof value.error.message !== 'string') {
    return new WindowsDesktopError('The desktop worker returned an invalid error.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
  }
  const { code, message } = value.error
  switch (code) {
    case 'WINDOWS_DESKTOP_NOT_RUNNING':
    case 'WINDOWS_DESKTOP_STALE_DOCUMENT':
    case 'WINDOWS_DESKTOP_STALE_ELEMENT':
    case 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION':
    case 'WINDOWS_DESKTOP_ACCESS_DENIED':
    case 'WINDOWS_DESKTOP_UNAVAILABLE':
    case 'WINDOWS_DESKTOP_TIMEOUT':
    case 'WINDOWS_DESKTOP_PROTOCOL_ERROR':
    case 'WINDOWS_DESKTOP_OPERATION_FAILED':
    case 'WINDOWS_DESKTOP_INVALID_ARGS':
    case 'WINDOWS_DESKTOP_OUTPUT_LIMIT':
    case 'WINDOWS_DESKTOP_CLEANUP_FAILED':
      return new WindowsDesktopError(message, code)
    default:
      return new WindowsDesktopError('The desktop worker returned an unrecognized error.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
  }
}

function isMutation(operation: DesktopOperation): boolean {
  return operation === 'excel_write' || operation === 'outlook_draft' || operation === 'clipboard_write'
    || operation === 'uia_invoke' || operation === 'uia_set_value'
}

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([promise, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Owns one Agent's Office or UIA references until disposal or an interrupted request. */
export class DesktopWorker {
  private live: LiveWorker | undefined
  private tail: Promise<void> = Promise.resolve()
  private readonly lifecycle = new AbortController()
  private disposal: Promise<void> | undefined
  private unusable: WindowsDesktopError | undefined

  constructor(
    private readonly subprocess: Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>,
    private readonly config: DesktopConfig,
    private readonly kind: 'office' | 'uia' | 'uia-powershell' | 'capture' | 'ocr' | 'notifications' = 'office',
  ) {}

  private get maxResultBytes(): number {
    return this.kind === 'capture' ? captureFrameLimit(this.config.capture.maxImageBytes) : this.config.maxResultBytes
  }

  /**
   * Queue a fixed desktop operation; cancellation prevents queued work from dispatching.
   * @param operation - allowlisted worker operation.
   * @param args - validated JSON arguments, never executable PowerShell.
   * @param signal - caller-owned cancellation.
   * @returns the worker's validated JSON object.
   */
  request(
    operation: DesktopOperation, args: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const run = this.tail.then(() => this.perform(operation, args, combined))
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private fail(live: WorkerProcess, error: WindowsDesktopError): void {
    live.fault ??= error
    live.pending?.reject(error)
  }

  private receive(live: LiveWorker, chunk: Buffer | string): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    if (live.buffer.length + bytes.length > this.maxResultBytes) {
      this.fail(live, new WindowsDesktopError('Desktop output exceeded maxResultBytes.', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'))
      live.process.terminate()
      return
    }
    live.buffer = Buffer.concat([live.buffer, bytes])
    const end = live.buffer.indexOf(10)
    if (end < 0) return
    const frame = live.buffer.subarray(0, end)
    const remaining = live.buffer.subarray(end + 1)
    const pending = live.pending
    if (pending === undefined || remaining.length > 0) {
      this.fail(live, new WindowsDesktopError('Unexpected desktop worker output.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'))
      live.process.terminate()
      return
    }
    live.buffer = Buffer.alloc(0)
    let value: unknown
    try {
      const line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame)
      value = JSON.parse(line)
    } catch (cause) {
      this.fail(live, new WindowsDesktopError('Invalid desktop worker JSON.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR', { cause }))
      return
    }
    if (!isRecord(value) || value.id !== pending.id || typeof value.ok !== 'boolean') {
      this.fail(live, new WindowsDesktopError('Desktop response does not match its request.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'))
    } else if (!value.ok) {
      pending.reject(remoteError(value))
    } else if (!isRecord(value.value)) {
      this.fail(live, new WindowsDesktopError('Desktop response must contain a JSON object.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'))
    } else {
      pending.resolve(value.value)
    }
  }

  private async start(signal: AbortSignal): Promise<LiveWorker> {
    if (this.unusable !== undefined) throw this.unusable
    if (this.live !== undefined) {
      if (this.live.fault === undefined) return this.live
      await this.stop(this.live)
    }
    const hostNode = this.kind === 'uia' || this.kind === 'capture' || this.kind === 'ocr' || this.kind === 'notifications'
    const env = hostNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    const executable = await this.subprocess.resolveExecutable(
      hostNode ? globalThis.process.execPath : this.config.executable, env, signal,
    )
    signal.throwIfAborted()
    const settings = {
      uia: this.config.uia, maxTextChars: this.config.maxTextChars,
      maxRequestBytes: this.config.maxRequestBytes, maxResultBytes: this.maxResultBytes,
      enableMutations: this.config.enableMutations,
      ...(this.kind === 'capture' ? { capture: this.config.capture } : {}),
      ...(this.kind === 'ocr' || this.kind === 'notifications' ? { kind: this.kind, capture: this.config.capture, ocr: this.config.ocr, notifications: this.config.notifications } : {}),
    }
    const argv = hostNode
      ? [executable, '--input-type=module', '--eval', this.kind === 'capture' ? WINDOWS_CAPTURE_SCRIPT : this.kind === 'ocr' || this.kind === 'notifications' ? WINDOWS_NATIVE_READ_SCRIPT : WINDOWS_UIA_SCRIPT,
        this.kind === 'capture' ? import.meta.resolve('@deepseek-ai/node-addon-system/capture') : this.kind === 'ocr' ? import.meta.resolve('@deepseek-ai/node-addon-system/ocr') : this.kind === 'notifications' ? import.meta.resolve('@deepseek-ai/node-addon-system/notifications') : import.meta.resolve('@deepseek-ai/node-addon-system/uia'), JSON.stringify(settings)]
      : [executable, '-NoLogo', '-NoProfile', '-NonInteractive', this.kind === 'office' ? '-STA' : '-MTA',
        '-EncodedCommand', Buffer.from(desktopWorkerBootstrap(this.kind !== 'office'), 'utf16le').toString('base64')]
    const process = this.subprocess.spawn({
      argv,
      cwd: globalThis.process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: this.config.maxResultBytes } },
      graceMs: this.config.shutdownTimeoutMs,
      // The request deadline kills only a failed worker; successful requests retain it.
      signal: this.lifecycle.signal,
      env,
    })
    const owned: WorkerProcess = { process, buffer: Buffer.alloc(0), pending: undefined, fault: undefined, closing: undefined }
    void process.done.then(
      () => { this.fail(owned, new WindowsDesktopError('The desktop worker exited. Read the target again before continuing.', 'WINDOWS_DESKTOP_UNAVAILABLE')) },
      (cause: unknown) => {
        this.fail(owned, new WindowsDesktopError('The desktop worker failed to start or exited unexpectedly.', 'WINDOWS_DESKTOP_UNAVAILABLE', { cause }))
      },
    )
    if (process.stdin === undefined || process.stdout === undefined) {
      await this.stop(owned)
      throw new WindowsDesktopError('The subprocess provider did not expose desktop protocol streams.', 'WINDOWS_DESKTOP_UNAVAILABLE')
    }
    const live: LiveWorker = Object.assign(owned, { input: process.stdin })
    this.live = live
    process.stdout.on('data', (chunk: Buffer | string) => { this.receive(live, chunk) })
    process.stdout.on('error', (cause) => {
      this.fail(live, new WindowsDesktopError('Desktop output failed.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR', { cause }))
    })
    process.stdin.on('error', (cause) => {
      this.fail(live, new WindowsDesktopError('Desktop input failed.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR', { cause }))
    })
    if (this.kind === 'office') process.stdin.write(Buffer.from(WINDOWS_DESKTOP_SCRIPT, 'utf8').toString('base64') + '\n')
    if (this.kind === 'uia-powershell') {
      const encodedSettings = Buffer.from(JSON.stringify(settings), 'utf8').toString('base64')
      const source = `$settings = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedSettings}')));\n${WINDOWS_UIA_POWERSHELL_SCRIPT}`
      process.stdin.write(Buffer.from(source, 'utf8').toString('base64') + '\n')
    }
    return live
  }

  private async perform(
    operation: DesktopOperation, args: Readonly<Record<string, JsonValue>>, upstream: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    upstream.throwIfAborted()
    const id = randomUUID()
    const request = JSON.stringify({
      id, operation, args,
      limits: {
        maxItems: this.config.maxItems, maxCells: this.config.maxCells,
        maxTextChars: this.config.maxTextChars, maxResultBytes: this.maxResultBytes,
      },
    }) + '\n'
    if (Buffer.byteLength(request, 'utf8') > this.config.maxRequestBytes) {
      throw new WindowsDesktopError('Desktop request exceeds maxRequestBytes.', 'WINDOWS_DESKTOP_INVALID_ARGS')
    }
    using limit = deadline(upstream, this.config.timeoutMs, 'WINDOWS_DESKTOP_TIMEOUT')
    let dispatched = false
    try {
      const live = await this.start(limit.signal)
      limit.signal.throwIfAborted()
      if (live.fault !== undefined) throw live.fault
      const response = Promise.withResolvers<Record<string, JsonValue>>()
      live.pending = { id, ...response }
      try {
        // Observe the rejection before writing: an in-memory provider may reply synchronously.
        const waiting = withSignal(response.promise, limit.signal)
        dispatched = true
        try {
          live.input.write(request, (error) => {
            if (error !== null && error !== undefined) response.reject(error)
          })
        } catch (cause) {
          response.reject(cause)
        }
        const value = await waiting
        limit.signal.throwIfAborted()
        return value
      } finally {
        live.pending = undefined
      }
    } catch (cause) {
      const remoteFailure = cause instanceof WindowsDesktopError
        && ['WINDOWS_DESKTOP_NOT_RUNNING', 'WINDOWS_DESKTOP_STALE_DOCUMENT', 'WINDOWS_DESKTOP_STALE_ELEMENT',
          'WINDOWS_DESKTOP_UNSUPPORTED_ACTION', 'WINDOWS_DESKTOP_ACCESS_DENIED',
          'WINDOWS_DESKTOP_INVALID_ARGS', 'WINDOWS_DESKTOP_OPERATION_FAILED'].includes(cause.code)
      const effectUnknown = dispatched && isMutation(operation)
        && !(cause instanceof WindowsDesktopError && ['WINDOWS_DESKTOP_NOT_RUNNING', 'WINDOWS_DESKTOP_STALE_DOCUMENT',
          'WINDOWS_DESKTOP_STALE_ELEMENT', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION', 'WINDOWS_DESKTOP_INVALID_ARGS'].includes(cause.code))
      if (!remoteFailure && this.live !== undefined) {
        try {
          await this.stop(this.live)
        } catch (cleanupError) {
          if (!effectUnknown) throw cleanupError
          throw new WindowsDesktopError('The desktop write outcome is unknown and worker exit could not be confirmed. Inspect the target application and helper process before reloading; further requests are disabled.', 'WINDOWS_DESKTOP_CLEANUP_FAILED', { cause: new AggregateError([cause, cleanupError]) })
        }
      }
      if (effectUnknown) {
        throw new WindowsDesktopError('The desktop write may have completed or partially completed. Inspect the target before retrying; no rollback or automatic retry was performed.', 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN', { cause })
      }
      if (timeoutOf(limit.signal, 'WINDOWS_DESKTOP_TIMEOUT') !== undefined) {
        throw new WindowsDesktopError('The desktop request timed out. Its worker was stopped; read the target again before continuing.', 'WINDOWS_DESKTOP_TIMEOUT', { cause })
      }
      if (upstream.aborted) throw upstream.reason
      if (cause instanceof WindowsDesktopError) throw cause
      throw new WindowsDesktopError('Unable to execute the desktop request. Check the configured desktop capability and the interactive session.', 'WINDOWS_DESKTOP_UNAVAILABLE', { cause })
    }
  }

  private stop(live: WorkerProcess): Promise<void> {
    live.closing ??= (async () => {
      using limit = deadline(undefined, this.config.shutdownTimeoutMs, 'WINDOWS_DESKTOP_CLEANUP_TIMEOUT')
      try {
        live.process.terminate()
        const exited = await live.process.waitForExit(limit.signal)
        if (!exited) throw new Error('The subprocess provider could not confirm worker exit')
        await withSignal(live.process.done.then(() => undefined, () => undefined), limit.signal)
      } catch (cause) {
        this.unusable = new WindowsDesktopError('Desktop worker exit could not be confirmed. Further requests are disabled; inspect the helper process before reloading this plugin.', 'WINDOWS_DESKTOP_CLEANUP_FAILED', { cause })
        throw this.unusable
      } finally {
        if (this.live === live) this.live = undefined
      }
    })()
    return live.closing
  }

  /** Stop queued work and wait for the worker's managed process range to exit. */
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.lifecycle.abort(new WindowsDesktopError('The desktop worker was disposed.', 'WINDOWS_DESKTOP_DISPOSED'))
      await this.tail
      if (this.live !== undefined) await this.stop(this.live)
      if (this.unusable !== undefined) throw this.unusable
    })()
    return this.disposal
  }
}
