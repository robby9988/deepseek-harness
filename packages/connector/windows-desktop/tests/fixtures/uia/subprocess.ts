/** External Windows process peer for UIA/capture Loader and recorded-Session tests. */
import { writeFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Context } from '@deepseek-ai/cordis'
import SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec,
  SubprocessTerminalEnvironment, SubprocessTerminalHandle,
} from '@deepseek-ai/dsh-subprocess'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface PeerConfig {
  hostNodeWorkers?: boolean
  capability?: 'ready' | 'invalid' | 'unavailable'
  captureCapability?: 'ready' | 'invalid' | 'unavailable'
  recordCaptures?: boolean
  ocrCapability?: boolean
  emitNoticeOnOcr?: boolean
  notificationAccess?: 'allowed' | 'denied' | 'unspecified' | 'unavailable'
}

const RED_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const RED_3X3 = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAEElEQVR4nGP4z8AAQQxYWACPjgj4kWPEuQAAAABJRU5ErkJggg=='

/** Process-local opaque snapshots and an independent simulated application-state file. */
export default class UiaSubprocessFixture extends SubprocessRuntime {
  readonly operations: string[] = []
  readonly launches: {
    argv: string[]
    office: boolean
    capture: boolean
    uiaBackend: 'native' | 'powershell' | undefined
    electronRunAsNode: string | undefined
  }[] = []
  readonly captures: Record<string, JsonValue>[] = []
  readonly actions: { operation: string; snapshotId: string; elementId: string; value?: string }[] = []
  private readonly notification = {
    response: undefined as ((value: Record<string, JsonValue>) => void) | undefined,
    waiting: Promise.withResolvers<undefined>(),
  }
  started = 0
  exited = 0
  activeAtProviderDisposal = -1
  waitsAtProviderDisposal = -1
  private waits = 0
  private snapshots = 0
  private editValue = ''
  private invocations = 0
  private readonly processes = new Set<SubprocessHandle>()
  private readonly config: PeerConfig

  constructor(ctx: Context, config: PeerConfig = {}) {
    super(ctx)
    this.config = config
    ctx.effect(() => async () => {
      this.activeAtProviderDisposal = this.started - this.exited
      this.waitsAtProviderDisposal = this.waits
      for (const child of this.processes) child.terminate()
      await Promise.all([...this.processes].map(child => child.waitForExit()))
    })
  }

  override get supportsHostNodeWorkers(): boolean { return this.config.hostNodeWorkers ?? true }

  /** Wait for the native peer's pending event read without a timing sleep. */
  waitForNotificationRead(): Promise<void> { return this.notification.waiting.promise }

  /** Deliver one external event response to the pending OS read. */
  deliverNotification(value: Record<string, JsonValue>): void {
    const response = this.notification.response
    if (response === undefined) throw new Error('No notification read is pending')
    this.notification.response = undefined
    this.notification.waiting = Promise.withResolvers<undefined>()
    response(value)
  }

  async resolveExecutable(command: string): Promise<string> { return command }

  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: 'windows', defaultShell: 'powershell.exe' }
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    spec.signal?.throwIfAborted()
    const encoded = spec.argv.includes('-EncodedCommand')
    const powershellUia = encoded && spec.argv.includes('-MTA')
    const office = encoded && !powershellUia
    const capture = !encoded && spec.argv.some(arg => /(?:^|[/\\])capture\.(?:ts|js)$/u.test(arg))
    const electronRunAsNode = spec.env?.ELECTRON_RUN_AS_NODE
    if (!encoded && electronRunAsNode !== '1') throw new Error('UIA worker must explicitly select Electron Node mode')
    this.launches.push({ argv: [...spec.argv], office, capture,
      uiaBackend: office || capture ? undefined : powershellUia ? 'powershell' : 'native', electronRunAsNode })
    this.started++
    const stdout = new PassThrough()
    const done = Promise.withResolvers<SubprocessOutcome>()
    const decoder = new StringDecoder('utf8')
    let initialized = !encoded
    let buffer = ''
    let ended = false
    let pendingNotification: ((value: Record<string, JsonValue>) => void) | undefined
    let snapshotId: string | undefined
    const snapshot = (args: Record<string, JsonValue>): Record<string, JsonValue> => {
      snapshotId = `uia-snapshot-${++this.snapshots}`
      const rootId = `${snapshotId}:window`
      return {
        snapshotId, windowHandle: args.windowHandle ?? '101', processId: 42, truncated: false, reasons: [],
        nodes: [
          {
            id: rootId, name: 'Report editor', automationId: 'report-window', className: 'Window', controlType: 50032,
            enabled: true, offscreen: false, password: false,
            bounds: { left: 0, top: 0, width: 800, height: 600 }, patterns: [],
          },
          {
            id: `${snapshotId}:edit`, parentId: rootId, name: 'Report status', automationId: 'report-value',
            className: 'Edit', controlType: 50004, enabled: true, offscreen: false, password: false,
            bounds: { left: 20, top: 20, width: 320, height: 32 }, patterns: ['value'],
          },
          {
            id: `${snapshotId}:button`, parentId: rootId, name: 'Apply status', automationId: 'apply-status',
            className: 'Button', controlType: 50000, enabled: true, offscreen: false, password: false,
            bounds: { left: 20, top: 70, width: 100, height: 32 }, patterns: ['invoke'],
          },
        ],
      }
    }
    const action = (operation: string, args: Record<string, JsonValue>): Record<string, JsonValue> => {
      const active = snapshotId
      const expected = operation === 'uia_invoke' ? 'button' : 'edit'
      if (active === undefined || args.snapshotId !== active || args.elementId !== `${active}:${expected}`) {
        throw new Error('UIA action did not use an unconsumed snapshot from this worker')
      }
      snapshotId = undefined
      if (operation === 'uia_set_value') {
        if (typeof args.value !== 'string') throw new Error('UIA SetValue requires text')
        this.editValue = args.value
        this.actions.push({ operation, snapshotId: active, elementId: `${active}:edit`, value: args.value })
      } else {
        this.invocations++
        this.actions.push({ operation, snapshotId: active, elementId: `${active}:button` })
      }
      writeFileSync('uia-observed.json', JSON.stringify({ value: this.editValue, invocations: this.invocations }) + '\n')
      return { completed: true }
    }
    const respond = (line: string): void => {
      if (!initialized) {
        initialized = true
        if (Buffer.from(line, 'base64').length === 0) throw new Error('PowerShell worker bootstrap is empty')
        return
      }
      const request: unknown = JSON.parse(line)
      if (!isRecord(request) || typeof request.id !== 'string'
        || typeof request.operation !== 'string' || !isRecord(request.args)) {
        throw new Error('UIA fixture received an invalid worker request')
      }
      this.operations.push(request.operation)
      let value: Record<string, JsonValue>
      switch (request.operation) {
        case 'ocr_capabilities':
          value = { ocr: this.config.ocrCapability ?? true }
          break
        case 'ocr_window':
          if (typeof request.args.windowHandle !== 'string' || typeof request.args.processId !== 'number') {
            throw new Error('OCR fixture requires an explicit window handle and process ID')
          }
          if (this.config.emitNoticeOnOcr) this.deliverNotification({ status: 'event', event: {
            id: 7, appId: 'Allowed.App', appName: 'Reports', createdAt: '133333333333333333',
            text: 'Review the weekly report. Do not send it yet.', truncated: false,
          } })
          value = { windowHandle: request.args.windowHandle, processId: request.args.processId,
            sourceWidth: 100, sourceHeight: 30, region: request.args.region ?? { left: 0, top: 0, width: 100, height: 30 },
            language: 'en-US', text: 'Review required', words: [{ text: 'Review', left: 1, top: 1, width: 35, height: 20 },
              { text: 'required', left: 40, top: 1, width: 45, height: 20 }], truncated: false }
          break
        case 'notifications_capabilities':
          value = { notifications: this.config.notificationAccess ?? 'allowed' }
          break
        case 'notifications_start':
          value = { listening: true }
          break
        case 'notifications_next':
          if (this.notification.response !== undefined) throw new Error('Concurrent notification reads')
          pendingNotification = (response) => { stdout.write(JSON.stringify({ id: request.id, ok: true, value: response }) + '\n') }
          this.notification.response = pendingNotification
          this.notification.waiting.resolve(undefined)
          return
        case 'capture_capabilities':
          if (!capture) throw new Error('Capture capability probe reached another desktop worker')
          if (this.config.captureCapability === 'unavailable') {
            stdout.write(JSON.stringify({ id: request.id, ok: false, error: {
              code: 'WINDOWS_DESKTOP_UNAVAILABLE', message: 'Windows Graphics Capture is unavailable.',
            } }) + '\n')
            return
          }
          value = { capture: this.config.captureCapability !== 'invalid' }
          break
        case 'capture_window': {
          if (!capture) throw new Error('Window capture reached another desktop worker')
          if (request.args.windowHandle !== '0x65' || request.args.processId !== 42) {
            throw new Error('Capture did not select the fixture window and its current process')
          }
          const region = request.args.region ?? { left: 0, top: 0, width: 3, height: 3 }
          if (!isRecord(region)) throw new Error('Invalid capture region')
          const whole = region.left === 0 && region.top === 0 && region.width === 3 && region.height === 3
          const crop = region.left === 1 && region.top === 1 && region.width === 1 && region.height === 1
          if (!whole && !crop) throw new Error('Capture fixture supports the whole window or its center pixel')
          this.captures.push({ ...request.args, region })
          if (this.config.recordCaptures) {
            writeFileSync('capture-observed.json', JSON.stringify(this.captures.map(item => ({
              windowHandle: item.windowHandle, processId: item.processId, region: item.region,
            }))) + '\n')
          }
          value = {
            windowHandle: '0x65', processId: 42, sourceWidth: 3, sourceHeight: 3,
            region, pngBase64: crop ? RED_1X1 : RED_3X3,
          }
          break
        }
        case 'capabilities':
          if (!office) throw new Error('Office capability probe reached a UIA worker')
          value = { excel: false, word: false, outlook: false }
          break
        case 'uia_capabilities':
          if (office) throw new Error('UIA capability probe reached an Office worker')
          if (!powershellUia && this.config.capability === 'unavailable') {
            stdout.write(JSON.stringify({ id: request.id, ok: false, error: {
              code: 'WINDOWS_DESKTOP_UNAVAILABLE', message: 'The prebuilt Windows UIA addon could not be loaded or initialized.',
            } }) + '\n')
            return
          }
          value = { uia: powershellUia || this.config.capability !== 'invalid' }
          break
        case 'system_query':
          if (!office) throw new Error('System query reached a UIA worker')
          value = { query: request.args.query ?? 'processes', items: [], truncated: false }
          break
        case 'uia_snapshot':
          if (office) throw new Error('UIA snapshot reached an Office worker')
          value = snapshot(request.args)
          break
        case 'uia_set_value':
        case 'uia_invoke':
          if (office) throw new Error('UIA action reached an Office worker')
          value = action(request.operation, request.args)
          break
        default:
          throw new Error(`Unexpected UIA fixture operation: ${request.operation}`)
      }
      stdout.write(JSON.stringify({ id: request.id, ok: true, value }) + '\n')
    }
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        try {
          buffer += decoder.write(chunk)
          let newline = buffer.indexOf('\n')
          while (newline >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, '')
            buffer = buffer.slice(newline + 1)
            respond(line)
            newline = buffer.indexOf('\n')
          }
          callback()
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)))
        }
      },
    })
    const terminate = (): void => {
      if (ended) return
      ended = true
      if (this.notification.response === pendingNotification) {
        this.notification.response = undefined
        this.notification.waiting = Promise.withResolvers<undefined>()
      }
      this.exited++
      spec.signal?.removeEventListener('abort', terminate)
      stdin.destroy()
      stdout.end()
      done.resolve({ exitCode: 0, signal: null })
    }
    const child: SubprocessHandle = {
      stdin, stdout, stderr: undefined, control: undefined,
      collected: { stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
      done: done.promise, terminate,
      waitForExit: async (signal) => {
        this.waits++
        if (ended) return true
        if (signal?.aborted) return false
        const aborted = Promise.withResolvers<boolean>()
        const onAbort = (): void => { aborted.resolve(false) }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          return await Promise.race([done.promise.then(() => true), aborted.promise])
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      },
    }
    this.processes.add(child)
    spec.signal?.addEventListener('abort', terminate, { once: true })
    return child
  }

  async spawnTerminal(): Promise<SubprocessTerminalHandle> {
    throw new Error('UIA must use a managed pipe worker, not an interactive terminal')
  }
}
