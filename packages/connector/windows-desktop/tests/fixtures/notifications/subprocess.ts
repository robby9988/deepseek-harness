/** Controlled external subprocess fixture for Office capability probing and notification streaming. */
import { PassThrough, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import SubprocessRuntime, {
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessSpawnSpec,
  type SubprocessTerminalEnvironment,
  type SubprocessTerminalHandle,
} from '@deepseek-ai/dsh-subprocess'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface NotificationPeerConfig {
  notificationAccess?: 'allowed' | 'denied' | 'unspecified' | 'unavailable'
  emitNoticeOnQuery?: boolean
}

export default class NotificationPeer extends SubprocessRuntime {
  readonly operations: string[] = []
  started = 0
  exited = 0
  activeAtProviderDisposal = 0
  private pendingNotification: ((value: Record<string, JsonValue>) => void) | undefined
  private notificationWaiting = Promise.withResolvers<undefined>()
  private readonly releases: (() => void)[] = []

  constructor(ctx: Context, private readonly peerConfig: NotificationPeerConfig = {}) {
    super(ctx)
    ctx.effect(() => async () => {
      this.activeAtProviderDisposal = this.started - this.exited
      for (const release of [...this.releases]) release()
    })
  }

  override get supportsHostNodeWorkers(): boolean {
    return true
  }

  async resolveExecutable(command: string): Promise<string> {
    return command
  }

  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: 'windows' }
  }

  waitForNotificationRead(): Promise<undefined> {
    return this.notificationWaiting.promise
  }

  deliverNotification(value: Record<string, JsonValue>): void {
    const resolve = this.pendingNotification
    if (resolve === undefined) throw new Error('No notification read is pending')
    this.pendingNotification = undefined
    this.notificationWaiting = Promise.withResolvers<undefined>()
    resolve(value)
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.started++
    const hostNode = spec.env?.ELECTRON_RUN_AS_NODE === '1'
    let initialized = hostNode
    let closed = false
    const stdout = new PassThrough()
    const done = Promise.withResolvers<SubprocessOutcome>()
    const finish = (): void => {
      if (closed) return
      closed = true
      this.exited++
      stdout.end()
      stdin.destroy()
      done.resolve({ exitCode: 0, signal: null })
    }
    this.releases.push(finish)
    const reply = (id: string, value: Record<string, JsonValue>): void => {
      if (!closed) stdout.write(JSON.stringify({ id, ok: true, value }) + '\n')
    }
    const stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (!initialized) {
          initialized = true
          callback()
          return
        }
        const parsed: unknown = JSON.parse(chunk.toString('utf8'))
        if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.operation !== 'string') {
          callback(new Error('Invalid fixture request'))
          return
        }
        const { id, operation } = parsed
        this.operations.push(operation)
        switch (operation) {
          case 'capabilities':
            reply(id, { excel: false, word: false, outlook: false })
            break
          case 'system_query':
            if (this.peerConfig.emitNoticeOnQuery && this.pendingNotification !== undefined) {
              this.deliverNotification({
                status: 'event',
                event: {
                  id: 7,
                  appId: 'Allowed.App',
                  appName: 'Allowed',
                  createdAt: '133333333333333333',
                  text: 'Please prepare a review draft.',
                  truncated: false,
                },
              })
            }
            reply(id, { query: 'foreground', items: [{ windowHandle: '101', processId: 42, title: 'Review required', titleTruncated: false }], truncated: false })
            break
          case 'notifications_capabilities':
            reply(id, { notifications: this.peerConfig.notificationAccess ?? 'allowed' })
            break
          case 'notifications_start':
            reply(id, { listening: true })
            break
          case 'notifications_next':
            this.pendingNotification = (value) => { reply(id, value) }
            this.notificationWaiting.resolve(undefined)
            break
          case 'notifications_close':
            reply(id, { closed: true })
            break
          default:
            stdout.write(JSON.stringify({ id, ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS', message: `Unsupported fixture op: ${operation}` } }) + '\n')
        }
        callback()
      },
    })
    return {
      stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: done.promise,
      terminate: finish,
      waitForExit: async () => {
        await done.promise.then(() => undefined, () => undefined)
        return true
      },
    }
  }

  async spawnTerminal(): Promise<SubprocessTerminalHandle> {
    throw new Error('Unexpected PTY allocation')
  }
}
