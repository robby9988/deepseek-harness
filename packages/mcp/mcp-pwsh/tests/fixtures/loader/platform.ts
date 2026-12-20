/** Only the external Windows processes are substituted; the Host relay and gateway run unchanged. */
import { PassThrough, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SubprocessRuntime, {
  type SubprocessHandle, type SubprocessOutcome, type SubprocessSpawnSpec, type SubprocessTerminalHandle,
} from '@deepseek-ai/dsh-subprocess'
import type {
  TerminalBackendSession, TerminalReadRequest, TerminalSendOperation, TerminalSendRequest, TerminalSendResult, TerminalSessionStatus,
} from '@deepseek-ai/dsh-terminal'
import type { GatewayRequest, GatewayRequestId, GatewayResponse } from '../../../src/protocol.ts'

const START = /'__DSH_PERSISTENT_PWSH_' \+ '(START_[0-9a-f-]+__)'/
const END = /'__DSH_PERSISTENT_PWSH_' \+ '(END_[0-9a-f-]+:)'/

/** One fake Windows relay, connected to the real Host through its actual NDJSON protocol. */
export class RelayFixture {
  readonly stdout = new PassThrough()
  readonly completed = Promise.withResolvers<SubprocessOutcome>()
  readonly exit = Promise.withResolvers<undefined>()
  readonly writes: string[] = []
  readonly requests: GatewayRequest[] = []
  readonly responses: GatewayResponse[] = []
  readonly stdin: Writable
  readonly pid: number
  clientPid?: number
  closed = false
  private buffer = ''
  private pending: ReturnType<typeof Promise.withResolvers<GatewayResponse>> | undefined

  constructor(pid: number) {
    this.pid = pid
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        try {
          this.buffer += chunk.toString('utf8')
          let end: number
          while ((end = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, end)
            this.buffer = this.buffer.slice(end + 1)
            this.accept(line)
          }
          callback()
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)))
        }
      },
    })
  }

  private accept(line: string): void {
    this.writes.push(line)
    if (this.writes.length === 1) return // Trusted script source, never executable model text.
    const envelope = JSON.parse(line) as { type: string; clientPid?: number; pipeName?: string; response?: GatewayResponse }
    if (envelope.type === 'configure') {
      if (typeof envelope.clientPid !== 'number' || typeof envelope.pipeName !== 'string') throw new Error('Missing relay configuration')
      this.clientPid = envelope.clientPid
      this.stdout.write(`${JSON.stringify({ type: 'ready', relayPid: this.pid, pipeName: envelope.pipeName })}\n`)
    } else if (envelope.type === 'response' && envelope.response !== undefined) {
      const pending = this.pending
      if (pending === undefined) throw new Error('Unexpected Host response')
      this.responses.push(envelope.response)
      this.pending = undefined
      pending.resolve(envelope.response)
    } else {
      throw new Error('Unexpected Host relay envelope')
    }
  }

  async request(request: GatewayRequest): Promise<GatewayResponse> {
    if (this.closed || this.pending !== undefined) throw new Error('Relay is closed or busy')
    const pending = Promise.withResolvers<GatewayResponse>()
    this.pending = pending
    this.requests.push(request)
    this.stdout.write(`${JSON.stringify({ type: 'request', request })}\n`)
    const response = await pending.promise
    // A real pipe yields between successive framed requests as the Host drains its write.
    await new Promise<void>(resolve => setImmediate(resolve))
    return response
  }

  terminate(): void {
    if (this.closed) return
    this.closed = true
    this.pending?.reject(new Error('Relay terminated before a response'))
    this.pending = undefined
    this.stdout.end()
    this.completed.resolve({ exitCode: 0, signal: null })
    this.exit.resolve(undefined)
  }
}

/** Fake PTY framing; command behavior forwards data to the real Host instead of calling product APIs. */
export class TerminalFixture implements TerminalBackendSession {
  readonly motd = 'PS fixture> '
  readonly closes: string[] = []
  readonly commands: string[] = []
  readonly pid: number
  private readonly platform: WindowsPlatformFixture
  private current: TerminalSessionStatus = { kind: 'running' }
  private scrollback = this.motd

  constructor(pid: number, platform: WindowsPlatformFixture) {
    this.pid = pid
    this.platform = platform
  }

  startSend(request: TerminalSendRequest): TerminalSendOperation {
    request.signal?.throwIfAborted()
    this.commands.push(request.text)
    const done = this.run(request)
    return { done, readOutput: () => ({ delta: '', truncated: false }), cancel: () => false }
  }

  private async run(request: TerminalSendRequest): Promise<TerminalSendResult> {
    const startSuffix = START.exec(request.text)?.[1]
    const endSuffix = END.exec(request.text)?.[1]
    if (startSuffix === undefined || endSuffix === undefined) throw new Error('Persistent PowerShell did not provide its command markers')
    const start = `__DSH_PERSISTENT_PWSH_${startSuffix}`
    const end = `__DSH_PERSISTENT_PWSH_${endSuffix}`
    const value = await this.platform.command(this.pid, request.text)
    request.signal?.throwIfAborted()
    const viewport = `${start}\n${value}\n${end}0\n${this.motd}`
    this.scrollback += viewport
    return { viewport, waitReason: 'stdin_read', sessionStatus: this.current, truncated: false }
  }

  read(request: TerminalReadRequest) {
    const lines = this.scrollback.split('\n')
    const offset = request.offset ?? 0
    const end = Math.max(0, lines.length - offset)
    const start = Math.max(0, end - (request.count ?? 1000))
    return { text: lines.slice(start, end).join('\n'), totalLines: lines.length, lineBegin: offset, lineEnd: offset + end - start, truncated: false }
  }

  async signal() { return { delivered: true as const, targetPgid: this.pid } }
  status(): TerminalSessionStatus { return this.current }
  async close(reason: string): Promise<void> {
    if (this.current.kind === 'exited') return
    this.closes.push(reason)
    this.current = { kind: 'exited', exitCode: 0, signal: null }
  }
}

/** Subprocess and terminal provider for a Windows boundary unavailable on the test host. */
export default class WindowsPlatformFixture extends SubprocessRuntime {
  static inject = ['terminals']
  readonly relays: RelayFixture[] = []
  readonly terminals: TerminalFixture[] = []
  readonly spawnSpecs: SubprocessSpawnSpec[] = []
  languageMode = process.env.DSH_MCP_PWSH_FIXTURE_LANGUAGE ?? 'FullLanguage'
  private requestNumber = 0

  constructor(ctx: Context) {
    super(ctx)
    ctx.terminals.registerBackend({
      type: 'mcp-pwsh-fixture',
      spawn: async () => {
        const terminal = new TerminalFixture(500 + this.terminals.length, this)
        this.terminals.push(terminal)
        return terminal
      },
    })
    ctx.effect(() => async () => {
      for (const relay of this.relays) relay.terminate()
      await Promise.all(this.relays.map(relay => relay.exit.promise))
    })
  }

  async resolveExecutable(command: string): Promise<string> { return command }
  async terminalEnvironment() { return { platform: 'windows' as const } }
  async spawnTerminal(): Promise<SubprocessTerminalHandle> { throw new Error('Use the fixture terminal backend') }
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    spec.signal?.throwIfAborted()
    this.spawnSpecs.push(spec)
    const relay = new RelayFixture(900 + this.relays.length)
    this.relays.push(relay)
    const terminate = (): void => { relay.terminate() }
    spec.signal?.addEventListener('abort', terminate, { once: true })
    void relay.exit.promise.then(() => spec.signal?.removeEventListener('abort', terminate))
    return {
      stdin: relay.stdin, stdout: relay.stdout, stderr: undefined, control: undefined, collected: {},
      done: relay.completed.promise, terminate, waitForExit: async () => { await relay.exit.promise; return true },
    }
  }

  async command(pid: number, wrapped: string): Promise<string> {
    const probe = /__DSH_MCP_PROBE_[0-9a-f]+__/.exec(wrapped)?.[0]
    if (probe !== undefined) return `${probe}${pid}:${this.languageMode}`
    const ready = /__DSH_MCP_READY_[0-9a-f]+__/.exec(wrapped)?.[0]
    if (ready !== undefined) return ready
    if (wrapped.includes('__dsh_mcp_source_')) return ''
    if (wrapped.includes('Write-Output fixture-ok')) return 'fixture-ok'
    const relay = this.relays.findLast(item => item.clientPid === pid && !item.closed)
    if (relay === undefined) return 'The MCP provider commands are unavailable in this shell.'
    const id = brandString<GatewayRequestId>(`fixture-${++this.requestNumber}`)
    let request: GatewayRequest
    if (wrapped.includes('Get-ChildItem mcp:\\tools')) request = { id, method: 'servers', params: {} }
    else if (wrapped.includes('Get-ChildItem mcp:\\resources')) request = { id, method: 'resource_servers', params: {} }
    else if (wrapped.includes('Find-McpTool')) request = { id, method: 'search', params: { server: 'demo', query: 'employee' } }
    else if (wrapped.includes('Get-McpToolSchema')) request = { id, method: 'schema', params: { server: 'demo', name: 'employee_lookup' } }
    else if (wrapped.includes('Invoke-McpTool')) request = {
      id, method: 'invoke', params: {
        server: 'demo', name: 'employee_lookup',
        argumentsJson: JSON.stringify({ email: wrapped.includes('before-load@example.test') ? 'before-load@example.test' : 'ada@example.test' }),
      },
    }
    else if (wrapped.includes('Get-McpResource')) request = { id, method: 'resource_read', params: { server: 'demo', uri: 'memo://handbook' } }
    else throw new Error('The external PowerShell fixture does not implement this command')
    const response = await relay.request(request)
    return response.ok ? typeof response.value === 'string' ? response.value : JSON.stringify(response.value) : JSON.stringify(response.error)
  }
}
