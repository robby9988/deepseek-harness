/** Deterministic external Windows worker for the assembled desktop fixture. */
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

/** Windows pipe peer; its counters independently expose request and cleanup effects. */
export default class WindowsSubprocessFixture extends SubprocessRuntime {
  readonly operations: string[] = []
  readonly launches: string[][] = []
  started = 0
  exited = 0
  activeAtProviderDisposal = -1
  waitsAtProviderDisposal = -1
  private waits = 0
  private readonly processes = new Set<SubprocessHandle>()

  constructor(ctx: Context) {
    super(ctx)
    ctx.effect(() => async () => {
      this.activeAtProviderDisposal = this.started - this.exited
      this.waitsAtProviderDisposal = this.waits
      for (const process of this.processes) process.terminate()
      await Promise.all([...this.processes].map(process => process.waitForExit()))
    })
  }

  async resolveExecutable(command: string): Promise<string> {
    return command
  }

  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: 'windows', defaultShell: 'powershell.exe' }
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    spec.signal?.throwIfAborted()
    this.started++
    this.launches.push([...spec.argv])
    const stdout = new PassThrough()
    const done = Promise.withResolvers<SubprocessOutcome>()
    const decoder = new StringDecoder('utf8')
    let initialized = false
    let buffer = ''
    let ended = false
    const respond = (line: string): void => {
      if (!initialized) {
        initialized = true
        if (Buffer.from(line, 'base64').length === 0) throw new Error('Desktop worker bootstrap is empty')
        return
      }
      const request: unknown = JSON.parse(line)
      if (!isRecord(request)
        || typeof request.id !== 'string' || typeof request.operation !== 'string') {
        throw new Error('Desktop fixture received an invalid JSON request')
      }
      this.operations.push(request.operation)
      let value: JsonValue
      switch (request.operation) {
        case 'capabilities':
          value = { excel: true, word: true, outlook: true }
          break
        case 'system_query':
          value = { query: 'processes', items: [{ processId: 42, name: 'EXCEL' }], truncated: false }
          break
        default:
          throw new Error(`Unexpected fixture operation: ${request.operation}`)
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
      this.exited++
      spec.signal?.removeEventListener('abort', terminate)
      stdin.destroy()
      stdout.end()
      done.resolve({ exitCode: 0, signal: null })
    }
    const process: SubprocessHandle = {
      stdin,
      stdout,
      stderr: undefined,
      control: undefined,
      collected: { stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
      done: done.promise,
      terminate,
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
    this.processes.add(process)
    spec.signal?.addEventListener('abort', terminate, { once: true })
    return process
  }

  async spawnTerminal(): Promise<SubprocessTerminalHandle> {
    throw new Error('Desktop JSON requests must not allocate an interactive terminal')
  }
}
