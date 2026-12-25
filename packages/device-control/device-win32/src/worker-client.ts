/** Serialized, bounded JSONL helper clients for isolated Win32 workers. */
import { randomUUID } from 'node:crypto'
import type { Writable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { DeviceControlError } from '@deepseek-ai/dsh-device-control'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { captureFrameLimit, WIN32_CAPTURE_WORKER_SCRIPT } from './capture-worker-script.ts'
import type { DeviceWin32Config } from './config.ts'
import { WIN32_INPUT_WORKER_SCRIPT } from './input-worker-script.ts'
import { mapNativeError } from './mapping.ts'
import { WIN32_UIA_WORKER_SCRIPT } from './uia-worker-script.ts'
import { WIN32_WINDOWS_LIST_SCRIPT } from './windows-list-script.ts'

/** Independent isolated worker kinds owned by `@deepseek-ai/dsh-device-win32`. */
export type Win32WorkerKind = 'uia' | 'capture' | 'input' | 'windows'

/** Minimal worker port implemented by {@link Win32Worker} and unit-test fakes. */
export interface Win32WorkerPort {
  /** Send one serialized operation to the helper and return its validated JSON object. */
  request(operation: string, args: Readonly<Record<string, JsonValue>>, signal: AbortSignal): Promise<Record<string, JsonValue>>
  /** Abort queued work and wait for the managed helper process to exit. */
  dispose(): Promise<void>
}

interface PendingReply {
  readonly id: string
  resolve(value: Record<string, JsonValue>): void
  reject(error: unknown): void
}

interface WorkerProcess {
  readonly process: SubprocessHandle
  buffer: Buffer
  pending: PendingReply | undefined
  interruptId: string | undefined
  fault: DeviceControlError | undefined
  closing: Promise<void> | undefined
}

interface LiveWorker extends WorkerProcess {
  readonly input: Writable
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isMutatingOperation(operation: string): boolean {
  return operation === 'uia_invoke' || operation === 'uia_set_value' || operation === 'uia_toggle'
    || operation === 'uia_select' || operation === 'uia_expand_collapse' || operation === 'uia_scroll'
    || operation === 'uia_window_op' || operation === 'post_click' || operation === 'pointer_click'
    || operation === 'pointer_drag' || operation === 'pointer_scroll' || operation === 'key_combo'
    || operation === 'type_text'
}

const TIER3_OPERATIONS: ReadonlySet<string> = new Set([
  'pointer_click',
  'pointer_drag',
  'pointer_scroll',
  'key_combo',
  'type_text',
])

const INTERRUPT_GRACE_MS = 500

const KNOWN_SAFE_RETRY_CODES: ReadonlySet<string> = new Set([
  'DEVICE_INVALID_ARGS',
  'DEVICE_STALE_SNAPSHOT',
  'DEVICE_UNSUPPORTED_ACTION',
  'DEVICE_TARGET_UNAVAILABLE',
  'DEVICE_UIPI_BLOCKED',
  'DEVICE_TOCTOU_RETRY_REQUIRED',
])

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const onAbort = (): void => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Owns one disposable host-local worker process for UIA, WGC/OCR, input/overlay, or window listing.
 * Writes never auto-retry; uncertain transport failures fail closed with `DEVICE_OUTCOME_UNKNOWN`.
 */
export class Win32Worker implements Win32WorkerPort {
  private live: LiveWorker | undefined
  private tail: Promise<void> = Promise.resolve()
  private readonly lifecycle = new AbortController()
  private disposal: Promise<void> | undefined
  private unusable: DeviceControlError | undefined

  /**
   * Create a lazy worker wrapper; no process spawns until the first request.
   * @param subprocess - subprocess runtime exposing host-local Node workers and PowerShell.
   * @param config - resolved provider settings and budgets.
   * @param kind - isolated worker role.
   */
  constructor(
    private readonly subprocess: Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>,
    private readonly config: DeviceWin32Config,
    private readonly kind: Win32WorkerKind,
    private readonly getMaxTextChars: () => number = () => 32_768,
  ) {}

  private get maxResultBytes(): number {
    return this.kind === 'capture' ? captureFrameLimit(this.config.capture.maxImageBytes) : this.config.maxResultBytes
  }

  /**
   * Queue one serialized operation; caller cancellation prevents queued work from dispatching.
   * @param operation - allowlisted worker operation name.
   * @param args - validated JSON object arguments.
   * @param signal - caller cancellation signal.
   * @returns validated JSON object returned by the worker.
   */
  request(
    operation: string,
    args: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const run = this.tail.then(() => this.perform(operation, args, combined))
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private fail(live: WorkerProcess, error: DeviceControlError): void {
    live.fault ??= error
    live.pending?.reject(error)
  }

  private receive(live: LiveWorker, chunk: Buffer | string): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    if (live.buffer.length + bytes.length > this.maxResultBytes) {
      this.fail(live, new DeviceControlError('Win32 worker output exceeded maxResultBytes.', 'DEVICE_OUTPUT_LIMIT'))
      live.process.terminate()
      return
    }
    live.buffer = Buffer.concat([live.buffer, bytes])
    for (;;) {
      const end = live.buffer.indexOf(10)
      if (end < 0) return
      const frame = live.buffer.subarray(0, end)
      live.buffer = live.buffer.subarray(end + 1)
      let value: unknown
      try {
        const line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame)
        value = JSON.parse(line)
      } catch (cause) {
        this.fail(live, new DeviceControlError('Invalid Win32 worker JSON.', 'DEVICE_PROTOCOL_ERROR', { cause }))
        return
      }
      if (isRecord(value) && live.interruptId !== undefined && value.id === live.interruptId) {
        live.interruptId = undefined
        continue
      }
      const pending = live.pending
      if (pending === undefined || live.buffer.length > 0) {
        this.fail(live, new DeviceControlError('Unexpected Win32 worker output.', 'DEVICE_PROTOCOL_ERROR'))
        live.process.terminate()
        return
      }
      if (!isRecord(value) || value.id !== pending.id || typeof value.ok !== 'boolean') {
        this.fail(live, new DeviceControlError('Win32 worker response does not match its request.', 'DEVICE_PROTOCOL_ERROR'))
      } else if (!value.ok) {
        if (!isRecord(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string') {
          pending.reject(new DeviceControlError('Win32 worker returned an invalid error envelope.', 'DEVICE_PROTOCOL_ERROR'))
        } else {
          pending.reject(mapNativeError(value.error.code, value.error.message))
        }
      } else if (!isRecord(value.value)) {
        this.fail(live, new DeviceControlError('Win32 worker response must contain a JSON object.', 'DEVICE_PROTOCOL_ERROR'))
      } else {
        pending.resolve(value.value)
      }
      return
    }
  }

  private buildArgv(executable: string): string[] {
    const settings = JSON.stringify({
      maxRequestBytes: this.config.maxRequestBytes,
      maxResultBytes: this.maxResultBytes,
      maxTextChars: this.getMaxTextChars(),
      uia: this.config.uia,
      capture: this.config.capture,
      ocr: this.config.ocr,
      input: this.config.input,
    })
    switch (this.kind) {
      case 'uia':
        return [
          executable, '--input-type=module', '--eval', WIN32_UIA_WORKER_SCRIPT,
          import.meta.resolve('@deepseek-ai/node-addon-system/uia'), settings,
        ]
      case 'capture':
        return [
          executable, '--input-type=module', '--eval', WIN32_CAPTURE_WORKER_SCRIPT,
          import.meta.resolve('@deepseek-ai/node-addon-system/capture'),
          import.meta.resolve('@deepseek-ai/node-addon-system/ocr'),
          settings,
        ]
      case 'input':
        return [
          executable, '--input-type=module', '--eval', WIN32_INPUT_WORKER_SCRIPT,
          import.meta.resolve('@deepseek-ai/node-addon-system/input'),
          import.meta.resolve('@deepseek-ai/node-addon-system/overlay'),
          settings,
        ]
      case 'windows': {
        const encoded = Buffer.from(WIN32_WINDOWS_LIST_SCRIPT, 'utf8').toString('base64')
        const bootstrap = `& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))))`
        return [
          executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-MTA',
          '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64'),
        ]
      }
    }
  }

  private async start(signal: AbortSignal): Promise<LiveWorker> {
    if (this.unusable !== undefined) throw this.unusable
    if (this.live !== undefined) {
      if (this.live.fault === undefined) return this.live
      await this.stop(this.live)
    }
    const hostNode = this.kind !== 'windows'
    const env = hostNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    const executable = await this.subprocess.resolveExecutable(
      hostNode ? globalThis.process.execPath : this.config.executable,
      env,
      signal,
    )
    signal.throwIfAborted()
    const proc = this.subprocess.spawn({
      argv: this.buildArgv(executable),
      cwd: globalThis.process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: this.config.maxResultBytes } },
      graceMs: this.config.shutdownTimeoutMs,
      signal: this.lifecycle.signal,
      env,
    })
    const owned: WorkerProcess = {
      process: proc,
      buffer: Buffer.alloc(0),
      pending: undefined,
      interruptId: undefined,
      fault: undefined,
      closing: undefined,
    }
    void proc.done.then(
      () => { this.fail(owned, new DeviceControlError('The Win32 worker exited before responding.', 'DEVICE_UNAVAILABLE')) },
      (cause: unknown) => { this.fail(owned, new DeviceControlError('The Win32 worker failed unexpectedly.', 'DEVICE_UNAVAILABLE', { cause })) },
    )
    if (proc.stdin === undefined || proc.stdout === undefined) {
      await this.stop(owned)
      throw new DeviceControlError('The subprocess provider did not expose worker stdio pipes.', 'DEVICE_UNAVAILABLE')
    }
    const live: LiveWorker = Object.assign(owned, { input: proc.stdin })
    this.live = live
    proc.stdout.on('data', (chunk: Buffer | string) => { this.receive(live, chunk) })
    proc.stdout.on('error', (cause) => {
      this.fail(live, new DeviceControlError('Win32 worker stdout failed.', 'DEVICE_PROTOCOL_ERROR', { cause }))
    })
    proc.stdin.on('error', (cause) => {
      this.fail(live, new DeviceControlError('Win32 worker stdin failed.', 'DEVICE_PROTOCOL_ERROR', { cause }))
    })
    return live
  }

  private async perform(
    operation: string,
    args: Readonly<Record<string, JsonValue>>,
    upstream: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    upstream.throwIfAborted()
    const id = randomUUID()
    const frame = JSON.stringify({ id, operation, args }) + '\n'
    if (Buffer.byteLength(frame, 'utf8') > this.config.maxRequestBytes) {
      throw new DeviceControlError('Win32 worker request exceeded maxRequestBytes.', 'DEVICE_INVALID_ARGS')
    }
    using limit = deadline(upstream, this.config.timeoutMs, 'DEVICE_TIMEOUT')
    let dispatched = false
    try {
      const live = await this.start(limit.signal)
      limit.signal.throwIfAborted()
      if (live.fault !== undefined) throw live.fault
      const reply = Promise.withResolvers<Record<string, JsonValue>>()
      live.pending = { id, ...reply }
      const tryGracefulInterrupt = async (): Promise<Record<string, JsonValue> | undefined> => {
        if (this.kind !== 'input' || !TIER3_OPERATIONS.has(operation) || live.fault !== undefined) {
          return undefined
        }
        const interruptId = randomUUID()
        live.interruptId = interruptId
        const interruptFrame = JSON.stringify({ id: interruptId, operation: 'interrupt_input', args: {} }) + '\n'
        try {
          live.input.write(interruptFrame)
        } catch (writeError) {
          // Best-effort interrupt write; caller falls back to hard termination.
          void writeError
          live.interruptId = undefined
          return undefined
        }
        using grace = deadline(undefined, INTERRUPT_GRACE_MS, 'DEVICE_INTERRUPT_GRACE')
        try {
          return await withSignal(reply.promise, grace.signal)
        } catch (interruptOutcome) {
          if (interruptOutcome instanceof DeviceControlError && interruptOutcome.code === 'DEVICE_INTERRUPTED_BY_USER') {
            throw interruptOutcome
          }
          return undefined
        }
      }
      try {
        const waiting = withSignal(reply.promise, limit.signal)
        dispatched = true
        try {
          live.input.write(frame, (error) => {
            if (error !== null && error !== undefined) reply.reject(error)
          })
        } catch (cause) {
          reply.reject(cause)
        }
        let value: Record<string, JsonValue>
        try {
          value = await waiting
        } catch (waitError) {
          if (upstream.aborted && this.kind === 'input' && TIER3_OPERATIONS.has(operation)) {
            const graceful = await tryGracefulInterrupt()
            if (graceful !== undefined) return graceful
          }
          throw waitError
        }
        limit.signal.throwIfAborted()
        return value
      } finally {
        live.pending = undefined
        live.interruptId = undefined
      }
    } catch (cause) {
      const remoteFailure = cause instanceof DeviceControlError
        && (KNOWN_SAFE_RETRY_CODES.has(cause.code) || cause.code === 'DEVICE_INTERRUPTED_BY_USER')
      const effectUnknown = dispatched && isMutatingOperation(operation) && !remoteFailure
      if (!remoteFailure && this.live !== undefined) {
        try {
          await this.stop(this.live)
        } catch (cleanupError) {
          if (!effectUnknown) throw cleanupError
          throw new DeviceControlError(
            'The Win32 action outcome is unknown and worker exit could not be confirmed.',
            'DEVICE_CLEANUP_FAILED',
            { cause: new AggregateError([cause, cleanupError]) },
          )
        }
      }
      if (effectUnknown) {
        throw new DeviceControlError(
          'The Win32 action may have taken effect. Inspect the target before retrying; no automatic retry was performed.',
          'DEVICE_OUTCOME_UNKNOWN',
          { cause },
        )
      }
      if (timeoutOf(limit.signal, 'DEVICE_TIMEOUT') !== undefined) {
        throw new DeviceControlError('The Win32 worker request timed out; its process was terminated.', 'DEVICE_TIMEOUT', { cause })
      }
      if (cause instanceof DeviceControlError && cause.code === 'DEVICE_INTERRUPTED_BY_USER') throw cause
      if (upstream.aborted) throw upstream.reason
      if (cause instanceof DeviceControlError) throw cause
      throw new DeviceControlError('Unable to complete the Win32 worker request.', 'DEVICE_UNAVAILABLE', { cause })
    }
  }

  private stop(live: WorkerProcess): Promise<void> {
    live.closing ??= (async () => {
      using limit = deadline(undefined, this.config.shutdownTimeoutMs, 'DEVICE_CLEANUP_TIMEOUT')
      try {
        live.process.terminate()
        const exited = await live.process.waitForExit(limit.signal)
        if (!exited) throw new Error('The subprocess provider could not confirm Win32 worker exit')
        await withSignal(live.process.done.then(() => undefined, () => undefined), limit.signal)
      } catch (cause) {
        this.unusable = new DeviceControlError(
          'Win32 worker exit could not be confirmed; further requests are disabled.',
          'DEVICE_CLEANUP_FAILED',
          { cause },
        )
        throw this.unusable
      } finally {
        if (this.live === live) this.live = undefined
      }
    })()
    return live.closing
  }

  /**
   * Abort queued work and wait for the managed helper process to exit.
   * @returns resolves once cleanup finishes, or rejects with `DEVICE_CLEANUP_FAILED`.
   */
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.lifecycle.abort(new DeviceControlError('The Win32 worker was disposed.', 'DEVICE_DISPOSED'))
      await this.tail
      if (this.live !== undefined) await this.stop(this.live)
      if (this.unusable !== undefined) throw this.unusable
    })()
    return this.disposal
  }
}
