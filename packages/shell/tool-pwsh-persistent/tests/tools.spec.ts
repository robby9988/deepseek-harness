import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unsupportedModel, provideWorkingDirectoryFixture, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, type SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import TerminalSessionService from '@deepseek-ai/dsh-terminal'
import type {
  TerminalBackend,
  TerminalBackendSession,
  TerminalReadRequest,
  TerminalSendOperation,
  TerminalSendRequest,
  TerminalSendResult,
  TerminalSessionStatus,
  TerminalSignal,
  TerminalWaitReason,
} from '@deepseek-ai/dsh-terminal'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import * as ToolPwshPersistent from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import PwshLocalExecutor from '@deepseek-ai/dsh-pwsh-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { WindowsProbeFixture, sudoCapability } from './windows-fixture.ts'

const contexts: Context[] = []
let callNumber = 0

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

async function agent(ctx: Context, cwd: string | undefined): Promise<Agent> {
  const id = brandString<SessionId>(`persistent-pwsh-owner-${callNumber}`)
  const scope = ctx.plugin(() => {})
  const session = Session.create(id, [], {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 0,
    isSeeded: false,
    ...cwd === undefined ? {} : { cwd },
  })
  const value: Agent = {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: scope.ctx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(value)
  return value
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function call(
  ctx: Context,
  owner: Agent | undefined,
  command: string,
  signal = new AbortController().signal,
) {
  return executeToolFixture(ctx, {
    signal,
    callId: brandString<ToolCallId>(`persistent-pwsh-${++callNumber}`),
    name: 'pwsh',
    arguments: { command },
    ...owner === undefined ? {} : { agent: owner },
  })
}

type StubMode =
  | 'normal'
  | 'prompt-only'
  | 'prompt-crlf'
  | 'empty-read'
  | 'stalled-read'
  | 'exit'
  | 'signal-exit'
  | 'unknown-exit'
  | 'wait-for-abort'
  | 'end-on-abort'
  | 'idle-then-normal'
  | 'large'
  | 'nonzero'
  | 'torn-status'
  | 'finish-torn-status'
  | 'status-tail'
  | 'continue-status-tail'
  | 'end-only'
  | 'spawn-error'
  | 'send-error'
  | 'prompt-after-idle'
  | 'incremental-fallback'
  | 'empty-page-after-latest'
  | 'paged-scrollback'
  | 'with-echo'
  | 'echo-before-start'
  | 'echo-only'
  | 'start-before-complete'
  | 'finish-started-command'
  | 'start-only'
  | 'complete-between-reads'
  | 'with-readiness'
  | 'exit-after-send'
  | 'prompt-collision'

const START_PATTERN = /'__DSH_PERSISTENT_PWSH_' \+ '(START_[0-9a-f-]+__)'/
const END_PATTERN = /'__DSH_PERSISTENT_PWSH_' \+ '(END_[0-9a-f-]+:)'/

function emittedMarker(text: string, pattern: RegExp): string {
  const suffix = pattern.exec(text)?.[1]
  return suffix === undefined ? '' : `__DSH_PERSISTENT_PWSH_${suffix}`
}

class StubTerminalSession implements TerminalBackendSession {
  readonly motd = 'stub> '
  readonly pid = 123
  statusValue: TerminalSessionStatus = { kind: 'running' }
  scrollback = this.motd
  closed: string[] = []
  mode: StubMode
  sends = 0
  submitted: string[] = []
  pendingText = ''
  historyTruncated = false
  throwOnSend = false
  largeOutput = 'x'.repeat(100)
  statusChunks: string[] = []

  constructor(mode: StubMode) {
    this.mode = mode
  }

  startSend(request: TerminalSendRequest): TerminalSendOperation {
    this.sends += 1
    if (request.submit) this.submitted.push(request.text)
    if (this.mode === 'send-error') throw new Error('stub send failed')
    if (this.throwOnSend) throw new Error('PTY session has exited')
    if (this.mode === 'wait-for-abort' || this.mode === 'end-on-abort') {
      const done = new Promise<ReturnType<StubTerminalSession['result']>>((resolve) => {
        request.signal?.addEventListener('abort', () => {
          const start = emittedMarker(request.text, START_PATTERN)
          const end = emittedMarker(request.text, END_PATTERN)
          const output = this.mode === 'end-on-abort'
            ? `${start}\ninterrupted\n${end}130\n${this.motd}`
            : `${start}\npartial output`
          this.scrollback += output
          resolve(this.result(output, 'stdin_read'))
        }, { once: true })
      })
      return this.operation(done)
    }
    if (this.mode === 'idle-then-normal') {
      this.mode = 'normal'
      this.pendingText = request.text
      return this.operation(Promise.resolve(this.result('', 'inferred_idle')))
    }
    if (this.mode === 'prompt-after-idle') {
      if (request.text.length > 0) {
        this.pendingText = request.text
        const start = emittedMarker(request.text, START_PATTERN)
        const output = `${start}\npartial syntax output\n`
        this.scrollback += output
        return this.operation(Promise.resolve(this.result(output, 'inferred_idle')))
      }
      const end = emittedMarker(this.pendingText, END_PATTERN)
      const output = `pwsh: syntax error\n${end}1\n${this.motd}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'prompt-only' || this.mode === 'prompt-crlf') {
      const newline = this.mode === 'prompt-crlf' ? '\r\n' : '\n'
      const output = `${emittedMarker(request.text, START_PATTERN)}${newline}pwsh: syntax error${newline}${emittedMarker(request.text, END_PATTERN)}1${newline}${this.motd}${newline}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    const sent = request.text.length > 0 ? request.text : this.pendingText
    this.pendingText = ''
    const start = emittedMarker(sent, START_PATTERN)
    const end = emittedMarker(sent, END_PATTERN)
    const ready = request.promptAfter === undefined ? '' : `${request.promptAfter}\n`
    if (this.mode === 'start-before-complete' || this.mode === 'start-only' || this.mode === 'complete-between-reads') {
      this.pendingText = sent
      const output = request.submit ? `${start}\n` : ''
      this.scrollback += output
      if (this.mode === 'start-before-complete') this.mode = 'finish-started-command'
      if (this.mode === 'complete-between-reads') {
        this.mode = 'send-error'
        setTimeout(() => { this.scrollback += `hello from stub\n${end}0\n${this.motd}` }, 1)
      }
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'finish-started-command') {
      const output = `hello from stub\n${end}0\n${this.motd}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'echo-before-start' || this.mode === 'echo-only') {
      this.pendingText = sent
      const output = this.sends % 2 === 0 ? sent.slice(0, 1) : sent.slice(0, -70)
      this.scrollback += output
      if (this.mode === 'echo-before-start' && this.sends % 2 !== 0) this.mode = 'normal'
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'with-echo') {
      // The PSReadLine echo renders the submitted wrapper before the real
      // markers; the tool must strip it from the captured result.
      const output = `${sent}\n${start}\nhello from stub\n${end}0\n${ready}${this.motd}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'exit-after-send') {
      // A fast `exit` settles the send with an echoed wrapper and START
      // while the exit event is still in flight; the shell
      // flips to exited before the tool's next poll, exactly like the real
      // ConPTY backend. The tool must re-observe status instead of sending.
      const output = `${sent}\n${start}\n`
      this.scrollback += output
      const settled = this.result(output, 'inferred_idle')
      this.statusValue = { kind: 'exited', exitCode: 9, signal: null }
      this.throwOnSend = true
      return this.operation(Promise.resolve(settled))
    }
    if (this.mode === 'incremental-fallback') {
      const incremental = `${start}\nincrement\n${end}0\n${this.motd}`
      return this.operation(Promise.resolve(this.result(this.motd, 'stdin_read')), incremental)
    }
    if (this.mode === 'status-tail' || this.mode === 'continue-status-tail') {
      const prefix = this.mode === 'status-tail' ? `${start}\nkept  \ndsh> \n${end}` : ''
      const fragment = this.statusChunks.shift()
      if (fragment === undefined) throw new Error('missing scripted completion fragment')
      const output = prefix + fragment
      this.mode = this.statusChunks.length > 0 ? 'continue-status-tail' : 'send-error'
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'inferred_idle')))
    }
    if (this.mode === 'torn-status') {
      const output = `${start}\nhello from stub\n${end}`
      this.scrollback += output
      this.mode = 'finish-torn-status'
      return this.operation(Promise.resolve(this.result(output, 'inferred_idle')))
    }
    if (this.mode === 'finish-torn-status') {
      const output = `7\n${this.motd}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    if (this.mode === 'end-only') {
      const output = `recovered output\n${end}0\n${this.motd}`
      this.scrollback += output
      return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
    }
    const commandOutput = this.mode === 'large'
      ? this.largeOutput
      : this.mode === 'nonzero' ? ''
        : this.mode === 'prompt-collision' ? this.motd
          : 'hello from stub'
    const exitCode = this.mode === 'nonzero' ? 7 : 0
    const output = `${start}\n${commandOutput}\n${end}${exitCode}\n${this.mode === 'with-readiness' ? ready : ''}${this.motd}`
    this.scrollback += output
    if (this.mode === 'exit' || this.mode === 'signal-exit' || this.mode === 'unknown-exit') {
      const exitedOutput = `${start}\nhello from stub\n`
      this.scrollback = this.scrollback.slice(0, -output.length) + exitedOutput
      this.statusValue = this.mode === 'signal-exit'
        ? { kind: 'exited', exitCode: null, signal: 'SIGTERM' }
        : this.mode === 'exit'
          ? { kind: 'exited', exitCode: 9, signal: null }
          : { kind: 'exited', exitCode: null, signal: null }
      return this.operation(Promise.resolve(this.result(exitedOutput, 'session_exit')))
    }
    return this.operation(Promise.resolve(this.result(output, 'stdin_read')))
  }

  read(request: TerminalReadRequest) {
    if (this.mode === 'empty-read') {
      return { text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false }
    }
    if (this.mode === 'stalled-read') {
      return { text: 'stalled', totalLines: 1, lineBegin: 0, lineEnd: 0, truncated: false }
    }
    if (this.mode === 'empty-page-after-latest' && (request.offset ?? 0) > 0) {
      return { text: '', totalLines: 2, lineBegin: 1, lineEnd: 1, truncated: false }
    }
    const lines = this.scrollback.split('\n')
    if (this.mode === 'paged-scrollback') {
      const offset = request.offset ?? 0
      const end = lines.length - offset
      const start = Math.max(0, end - 3)
      const returnedLines = end - start
      return {
        text: lines.slice(start, end).join('\n'),
        totalLines: lines.length,
        lineBegin: offset,
        lineEnd: offset + returnedLines,
        truncated: this.historyTruncated,
      }
    }
    return {
      text: this.scrollback,
      totalLines: this.mode === 'empty-page-after-latest' ? lines.length + 1 : lines.length,
      lineBegin: 0,
      lineEnd: this.mode === 'empty-page-after-latest' ? 1 : lines.length,
      truncated: this.historyTruncated,
    }
  }

  signal(_signal: TerminalSignal) {
    return Promise.resolve({ delivered: true as const, targetPgid: 123 })
  }

  status() {
    return this.statusValue
  }

  async close(reason: string) {
    this.closed.push(reason)
    this.statusValue = { kind: 'exited', exitCode: 0, signal: null }
  }

  private result(viewport: string, waitReason: TerminalWaitReason) {
    return { viewport, waitReason, sessionStatus: this.statusValue, truncated: false }
  }

  private operation(done: Promise<ReturnType<StubTerminalSession['result']>>, delta = ''): TerminalSendOperation {
    return {
      done,
      readOutput: () => ({ delta, truncated: false }),
      cancel: () => false,
    }
  }
}

function stubBackend(initialMode: StubMode = 'normal') {
  const sessions: StubTerminalSession[] = []
  const backend: TerminalBackend = {
    type: 'stub',
    async spawn() {
      if (initialMode === 'spawn-error') throw new Error('stub spawn failed')
      const session = new StubTerminalSession(initialMode)
      sessions.push(session)
      return session
    },
  }
  return { backend, sessions }
}

async function setup(
  config: ToolPwshPersistent.Config = { backendType: 'stub' },
  initialMode: StubMode = 'normal',
) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(TerminalSessionService)
  const stub = stubBackend(initialMode)
  ctx.terminals.registerBackend(stub.backend)
  const fiber = await ctx.plugin(ToolPwshPersistent, config)
  return { ctx, stub, fiber, owner: await agent(ctx, '/workspace') }
}

describe('tool-pwsh-persistent', () => {
  it('audits one approval per inline sudo command and never changes system configuration', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ctx, owner, stub } = await setup({ backendType: 'stub', enableSudo: true })
    await ctx.plugin(WindowsProbeFixture)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
    await ctx.plugin(ApprovalService)
    owner.session.append('turn/start', { turn: 1 })
    const approval = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', approval)
    const invoke = () => executeToolFixture(ctx, {
      agent: owner, signal: new AbortController().signal,
      callId: brandString<ToolCallId>(`sudo-${++callNumber}`), name: 'pwsh_sudo',
      arguments: { command: 'Write-Output "reviewed 中文"', justification: 'inspect an administrator-only setting' },
    })
    await vi.waitFor(() => { expect(ctx.tools.getAll().some(tool => tool.name === 'pwsh_sudo')).toBe(true) })
    expect((await invoke()).isError).not.toBe(true)
    expect((await invoke()).isError).not.toBe(true)
    expect(approval).toHaveBeenCalledTimes(2)
    expect(stub.sessions).toHaveLength(1)
    expect(stub.sessions[0]?.sends).toBe(2)
    const requests = (ctx.subprocess as WindowsProbeFixture).requests
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      const probe = Buffer.from(request.argv.at(-1) ?? '', 'base64').toString('utf16le')
      expect(probe).toContain('Registry64')
      expect(probe).not.toMatch(/SetValue|sudo config|Start-Process/)
    }
    // Restore the host fact before real plugin disposal performs host work.
    platform.mockRestore()
  })

  it.each<ApprovalOutcome>(['rejected', 'unavailable', 'cancelled'])('starts no elevated command after %s approval', async (outcome) => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ctx, owner, stub } = await setup({ backendType: 'stub', enableSudo: true })
    await ctx.plugin(WindowsProbeFixture)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
    await ctx.plugin(ApprovalService)
    owner.session.append('turn/start', { turn: 1 })
    ctx.on('approval/request', () => Promise.resolve(outcome))
    await vi.waitFor(() => { expect(ctx.tools.getAll().some(tool => tool.name === 'pwsh_sudo')).toBe(true) })
    const result = await executeToolFixture(ctx, {
      agent: owner, signal: new AbortController().signal,
      callId: brandString<ToolCallId>(`sudo-${++callNumber}`), name: 'pwsh_sudo',
      arguments: { command: 'must not execute', justification: 'test rejection' },
    })
    expect(result.isError).toBe(true)
    expect(stub.sessions).toHaveLength(0)
    platform.mockRestore()
  })

  it('fails closed when sudo is unavailable, the policy is confined, or approval services unload', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ctx, owner, stub } = await setup({ backendType: 'stub', enableSudo: true })
    await ctx.plugin(WindowsProbeFixture)
    const policy = await ctx.plugin(SandboxPolicyService, { mode: 'read-only' })
    const approvalFiber = await ctx.plugin(ApprovalService)
    owner.session.append('turn/start', { turn: 1 })
    const transport = ctx.subprocess as WindowsProbeFixture
    const pendingAnswer = Promise.withResolvers<ApprovalOutcome>()
    let asked = false
    ctx.on('approval/request', () => { asked = true; return pendingAnswer.promise })
    const invoke = () => executeToolFixture(ctx, {
      agent: owner, signal: new AbortController().signal,
      callId: brandString<ToolCallId>(`sudo-${++callNumber}`), name: 'pwsh_sudo',
      arguments: { command: 'must not execute', justification: 'test cancellation' },
    })
    await vi.waitFor(() => { expect(ctx.tools.getAll().some(tool => tool.name === 'pwsh_sudo')).toBe(true) })
    expect(text(await invoke())).toContain('danger-full-access')
    expect(transport.requests).toHaveLength(0)
    await policy.dispose()
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
    await vi.waitFor(() => { expect(ctx.tools.getAll().some(tool => tool.name === 'pwsh_sudo')).toBe(true) })
    transport.output = JSON.stringify({ ...sudoCapability, policy: 1 })
    expect(text(await invoke())).toContain('disabled by policy')
    expect(asked).toBe(false)
    transport.output = JSON.stringify(sudoCapability)
    const pending = invoke()
    await vi.waitFor(() => { expect(asked).toBe(true) })
    await approvalFiber.dispose()
    pendingAnswer.resolve('allowed-once')
    expect((await pending).isError).toBe(true)
    expect(stub.sessions).toHaveLength(0)
    platform.mockRestore()
  })

  it('uses an explicitly configured pipe fallback only when no terminal was allocated', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', pipeFallback: true })
    await ctx.plugin(WindowsProbeFixture)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
    await ctx.plugin(PwshLocalExecutor)
    const transport = ctx.subprocess as WindowsProbeFixture
    transport.output = 'plain output'
    transport.errorOutput = 'diagnostic'
    transport.exitCode = 7
    const initialize = vi.fn()
    ctx.on('pwsh-persistent/command', async (_run, next) => { initialize(); return next() })
    const allocation = vi.spyOn(ctx.terminals, 'spawn').mockRejectedValue(new SubprocessError('no terminal module', 'SUBPROCESS_PTY_UNAVAILABLE'))
    const result = await call(ctx, owner, 'Write-Output plain')
    expect(result.isError).not.toBe(true)
    expect(text(result)).toContain('PowerShell pipe fallback: noninteractive')
    expect(text(result)).toContain('plain output')
    expect(text(result)).toContain('[stderr]\ndiagnostic')
    expect(text(result)).toContain('[exit code: 7]')
    expect(transport.requests).toHaveLength(1)
    expect(transport.requests[0]?.argv.at(-1)).toContain('Write-Output plain')
    expect(initialize).not.toHaveBeenCalled()
    expect(stub.sessions).toHaveLength(0)
    allocation.mockRejectedValue(new Error('startup failed after the terminal may have executed input'))
    expect((await call(ctx, owner, 'must not replay')).isError).toBe(true)
    expect(transport.requests).toHaveLength(1)
  })

  it('refuses an unconfined pipe executor when the session requires confinement', async () => {
    const { ctx, owner } = await setup({ backendType: 'stub', pipeFallback: true })
    await ctx.plugin(WindowsProbeFixture)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only' })
    await ctx.plugin(PwshLocalExecutor)
    vi.spyOn(ctx.terminals, 'spawn').mockRejectedValue(new SubprocessError('no terminal module', 'SUBPROCESS_PTY_UNAVAILABLE'))
    const result = await call(ctx, owner, 'must remain confined')
    expect(text(result)).toContain('sandboxing shell provider')
    expect((ctx.subprocess as WindowsProbeFixture).requests).toHaveLength(0)
  })

  it('does not enable pipe fallback implicitly', async () => {
    const { ctx, owner } = await setup()
    vi.spyOn(ctx.terminals, 'spawn').mockRejectedValue(new SubprocessError('no terminal module', 'SUBPROCESS_PTY_UNAVAILABLE'))
    expect(text(await call(ctx, owner, 'must not replay'))).toContain('no terminal module')
  })

  it('initializes only a pristine shell and revokes retained initialization before model commands', async () => {
    const { ctx, owner, stub } = await setup()
    const seen: boolean[] = []
    let saved: ToolPwshPersistent.PersistentPwshCommand | undefined
    ctx.on('pwsh-persistent/command', async (run, next) => {
      seen.push(run.fresh)
      saved = run
      expect(run.owner).toBe(owner)
      expect(run.exec.agent).toBe(owner)
      if (run.fresh) expect(await run.initialize('trusted bootstrap')).toBe('hello from stub')
      const result = await next()
      expect(() => run.initialize('late bootstrap')).toThrow('before the first command')
      return result
    })
    expect(text(await call(ctx, owner, 'first model command'))).toBe('hello from stub')
    expect(() => saved?.initialize('retained bootstrap')).toThrow('before the first command')
    expect(text(await call(ctx, owner, 'second model command'))).toBe('hello from stub')
    expect(seen).toEqual([true, false])
    expect(stub.sessions[0]?.sends).toBe(3)
  })

  it('synchronizes an existing shell only before the current command delegates', async () => {
    const { ctx, owner, stub } = await setup()
    let saved: ToolPwshPersistent.PersistentPwshCommand | undefined
    ctx.on('pwsh-persistent/command', async (run, next) => {
      if (saved !== undefined) expect(() => saved?.synchronize('stale sync')).toThrow('before command delegation')
      expect(await run.synchronize('trusted current state', new AbortController().signal)).toBe('hello from stub')
      saved = run
      const result = await next()
      expect(() => run.synchronize('late sync')).toThrow('before command delegation')
      return result
    })
    await call(ctx, owner, 'first')
    await call(ctx, owner, 'second')
    expect(stub.sessions).toHaveLength(1)
    expect(stub.sessions[0]?.sends).toBe(4)
    expect(() => saved?.synchronize('retained sync')).toThrow('before command delegation')
  })

  it('awaits extension teardown and prevents an old reset callback from closing a replacement shell', async () => {
    const { ctx, owner, stub } = await setup()
    let saved: ToolPwshPersistent.PersistentPwshCommand | undefined
    ctx.on('pwsh-persistent/command', async (run, next) => { saved ??= run; return next() })
    await call(ctx, owner, 'first')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const detach = ctx.on('pwsh-persistent/session-close', async () => { entered.resolve(undefined); await release.promise })
    const closed = vi.fn()
    const reset = saved!.reset('extension reset').then(closed)
    await entered.promise
    expect(closed).not.toHaveBeenCalled()
    release.resolve(undefined)
    await reset
    detach()
    expect(text(await call(ctx, owner, 'replacement'))).toBe('hello from stub')
    await saved!.reset('stale callback')
    expect(stub.sessions).toHaveLength(2)
    expect(stub.sessions[1]?.closed).toEqual([])
  })

  it('waits for extension teardown and preserves both errors when the terminal and extension fail to close', async () => {
    const { ctx, owner, stub } = await setup()
    let saved: ToolPwshPersistent.PersistentPwshCommand | undefined
    ctx.on('pwsh-persistent/command', async (run, next) => { saved = run; return next() })
    await call(ctx, owner, 'first')
    const terminalFailure = new Error('Terminal process did not close')
    const extensionFailure = new Error('MCP extension did not close')
    vi.spyOn(stub.sessions[0]!, 'close').mockRejectedValueOnce(terminalFailure)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('pwsh-persistent/session-close', async () => {
      entered.resolve(undefined)
      await release.promise
      throw extensionFailure
    })
    const reset = saved!.reset('extension reset')
    const settled = vi.fn()
    void reset.then(settled, settled)
    const assertion = expect(reset).rejects.toMatchObject({
      name: 'AggregateError', message: 'persistent PowerShell cleanup failed',
      errors: [terminalFailure, expect.objectContaining({ name: 'AggregateError', errors: [extensionFailure] })],
    })
    await entered.promise
    expect(settled).not.toHaveBeenCalled()
    release.resolve(undefined)
    await assertion
    expect(settled).toHaveBeenCalledOnce()
  })

  it('registers a configurable schema and reuses one owner shell', async () => {
    const { ctx, owner, stub, fiber } = await setup({
      backendType: 'stub',
      description: 'deployment-specific persistent shell',
    })
    const schema = ctx.tools.getAll()[0]
    expect(ctx.tools.getAll().map(item => item.name)).toEqual(['pwsh'])
    expect(schema?.description).toBe('deployment-specific persistent shell')
    expect(schema?.parameters).toMatchObject({
      required: ['command'],
      properties: { command: { type: 'string' } },
    })
    expect(ctx.tools.get('pwsh')?.presentCall?.({ command: 'pwd' }))
      .toEqual({ card: 'terminal', title: 'pwd' })

    expect(text(await call(ctx, owner, 'Write-Output one'))).toBe('hello from stub')
    expect(text(await call(ctx, owner, 'Write-Output two'))).toBe('hello from stub')
    expect(stub.sessions).toHaveLength(1)
    expect(stub.sessions[0]?.sends).toBe(2)

    const ownerWithoutCwd = await agent(ctx, undefined)
    expect(text(await call(ctx, ownerWithoutCwd, 'pwd'))).toBe('hello from stub')
    expect(stub.sessions).toHaveLength(2)

    await fiber.dispose()
    expect(ctx.tools.getAll()).toEqual([])
    expect(ctx.tools.get('pwsh')).toBeUndefined()
  })

  it.each([false, true])('strips the echoed wrapper from captured output with event-driven readiness %s', async (eventDrivenReadiness) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', eventDrivenReadiness })
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.mode = 'with-echo'
    const result = text(await call(ctx, owner, 'Write-Output hi'))
    expect(result).toBe('hello from stub')
    expect(result).not.toContain('__DSH_PERSISTENT_PWSH_START_')
    expect(result).not.toContain('__DSH_PERSISTENT_PWSH_END_')
    expect(result).not.toContain('__DSH_PERSISTENT_PWSH_READY_')
    expect(result).not.toContain('Invoke-Expression')
  })

  it('waits through PSReadLine stdin reads and partial echoes without resubmitting the command', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'echo-before-start'
    const result = text(await call(ctx, owner, 'Write-Output once'))

    expect(result).toBe('hello from stub')
    expect(session.sends).toBe(4)
    expect(session.submitted).toHaveLength(2)
    expect(session.submitted[1]).not.toMatch(/__DSH_PERSISTENT_PWSH_(?:START|END)_[0-9a-f-]+/)
    expect(session.closed).toEqual([])
  })

  it('times out an echo-only command without reporting the submitted source as its output', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 60 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'echo-only'
    const result = text(await call(ctx, owner, 'Write-Output never-started'))

    expect(result).toContain('timed out')
    expect(result).not.toContain('Invoke-Expression')
    expect(result).not.toContain('never-started')
    expect(session.submitted).toHaveLength(2)
    expect(session.closed).toContain('persistent pwsh command timed out')
  })

  it('waits for END when stdin_read settles after START but before command output', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'start-before-complete'

    expect(text(await call(ctx, owner, 'Write-Output once'))).toBe('hello from stub')
    expect(session.sends).toBe(3)
    expect(session.submitted).toHaveLength(2)
    expect(session.closed).toEqual([])
  })

  it('captures completion arriving between reads without starting a second terminal send', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'complete-between-reads'

    expect(text(await call(ctx, owner, 'Write-Output once'))).toBe('hello from stub')
    expect(session.sends).toBe(2)
    expect(session.submitted).toHaveLength(2)
    expect(session.closed).toEqual([])
  })

  it('times out and resets an input wait without END instead of exposing a still-busy shell', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 60 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'start-only'
    const originalSend = session.startSend.bind(session)
    session.startSend = (request) => {
      // The real backend rejects already-aborted sends. The deadline must be
      // handled between polls before issuing such a successor read.
      request.signal?.throwIfAborted()
      return originalSend(request)
    }

    const result = text(await call(ctx, owner, 'Read-Host'))
    expect(result).toContain('timed out')
    expect(result).toContain('next pwsh call starts from the workspace')
    expect(session.submitted).toHaveLength(2)
    expect(session.closed).toContain('persistent pwsh command timed out')
  })

  it.each([
    { transport: 'delta', limit: 1_000, body: 'received once' },
    { transport: 'viewport', limit: 1_000, body: 'received once' },
    { transport: 'delta', limit: 10, body: 'prefix1234' + 'x'.repeat(2_000) },
    { transport: 'viewport', limit: 10, body: 'prefix1234' + 'x'.repeat(2_000) },
  ])('retains split framing and bounded output with repeated $transport snapshots (limit $limit)', async ({ transport, limit, body }) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: limit })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    let chunks: string[] = []
    let viewport = ''
    let submissions = 0
    session.read = () => ({ text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false })
    session.startSend = (request) => {
      request.signal?.throwIfAborted()
      if (request.submit) {
        submissions += 1
        const start = emittedMarker(request.text, START_PATTERN)
        const end = emittedMarker(request.text, END_PATTERN)
        chunks = [start.slice(0, 20), start.slice(20) + '\n' + body, '', '', '', '\n' + end.slice(0, 20), end.slice(20), '0', '\n']
      } else {
        expect(request.text).toBe('')
      }
      const chunk = chunks.shift()
      if (chunk === undefined) throw new Error('The complete END must settle before another read')
      viewport += chunk
      return {
        done: Promise.resolve({
          viewport: transport === 'viewport' ? viewport : body,
          waitReason: 'stdin_read', sessionStatus: { kind: 'running' }, truncated: false,
        }),
        readOutput: () => ({ delta: transport === 'delta' ? chunk : '', truncated: false }),
        cancel: () => false,
      }
    }

    const result = text(await call(ctx, owner, 'Write-Output once'))
    if (limit >= body.length) {
      expect(result).toBe(body)
    } else {
      expect(result.startsWith('prefix1234<response clipped>')).toBe(true)
      expect(result).not.toContain('beginning of this command output was dropped')
      expect(result).not.toContain('\0')
    }
    expect(chunks).toEqual([])
    expect(submissions).toBe(1)
    expect(session.closed).toEqual([])
  })

  it.each([undefined, false])('omits readiness hints when the flag is %s', async (eventDrivenReadiness) => {
    const { ctx, owner } = await setup({
      backendType: 'stub',
      ...eventDrivenReadiness === undefined ? {} : { eventDrivenReadiness },
    })
    const sends = vi.spyOn(ctx.terminals, 'startSend')
    expect(text(await call(ctx, owner, 'Write-Output one'))).toBe('hello from stub')
    expect(text(await call(ctx, owner, 'Write-Output two'))).toBe('hello from stub')
    expect(sends).toHaveBeenCalledTimes(2)
    for (const [, , request] of sends.mock.calls) {
      expect(request).not.toHaveProperty('promptAfter')
      expect(request.text).not.toContain('__DSH_PERSISTENT_PWSH_READY_')
    }
  })

  it('uses a fresh literal readiness line per call without putting that line in the echoed input', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', eventDrivenReadiness: true }, 'with-readiness')
    const sends = vi.spyOn(ctx.terminals, 'startSend')
    expect(text(await call(ctx, owner, 'Write-Output one'))).toBe('hello from stub')
    expect(text(await call(ctx, owner, 'Write-Output two'))).toBe('hello from stub')
    expect(stub.sessions).toHaveLength(1)
    expect(sends).toHaveBeenCalledTimes(2)
    const anchors: string[] = []
    for (const [, , request] of sends.mock.calls) {
      const anchor = request.promptAfter
      expect(anchor).toMatch(/^__DSH_PERSISTENT_PWSH_READY_[a-f0-9-]+__$/)
      if (anchor === undefined) throw new Error('enabled command did not carry its readiness anchor')
      anchors.push(anchor)
      expect(anchor.length).toBeLessThanOrEqual(128)
      expect(request.text).not.toContain(anchor)
      expect(request.text).toMatch(END_PATTERN)
      expect(request).toMatchObject({ submit: true })
    }
    expect(new Set(anchors).size).toBe(2)
  })

  it.each([
    ['normal', 'hello from stub'],
    ['nonzero', '[exit code: 7]'],
  ] as const)('keeps %s output when an older provider ignores the readiness hint', async (mode, expected) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', eventDrivenReadiness: true }, mode)
    const sends = vi.spyOn(ctx.terminals, 'startSend')
    const result = await call(ctx, owner, 'Write-Output compatible')
    expect(result.isError).not.toBe(true)
    expect(text(result)).toBe(expected)
    expect(sends.mock.calls[0]?.[2].promptAfter).toBeDefined()
    expect(stub.sessions).toHaveLength(1)
    expect(stub.sessions[0]?.closed).toEqual([])
  })

  it('keeps the same command error when a legacy provider ignores the readiness hint', async () => {
    const legacy = await setup({ backendType: 'stub' }, 'prompt-only')
    const baseline = await call(legacy.ctx, legacy.owner, 'bad {')
    const hinted = await setup({ backendType: 'stub', eventDrivenReadiness: true }, 'prompt-only')
    const result = await call(hinted.ctx, hinted.owner, 'bad {')
    expect(result.isError).toBe(baseline.isError)
    expect(result.content).toEqual(baseline.content)
  })

  it("preserves command output that equals the backend's prompt text", async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!

    session.mode = 'prompt-collision'
    expect(text(await call(ctx, owner, 'complete prompt collision'))).toBe(session.motd)
  })

  it.each([
    ['0  \r\n', 0],
    ['7  \r\n', 7],
    ['0 \n', 0],
    ['7    \n', 7],
  ] as const)('accepts ASCII-padded completion status %j without changing output', async (tail, exitCode) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'status-tail'
    session.statusChunks = [tail]

    const result = await call(ctx, owner, 'padded completion')
    expect(result.isError).not.toBe(true)
    expect(text(result)).toBe('kept  \ndsh> ' + (exitCode === 0 ? '' : `\n[exit code: ${exitCode}]`))
    expect(session.sends).toBe(2)
  })

  it.each([0, 1, 2, 3, 4])('waits for the complete padded status newline at split %i', async (split) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'status-tail'
    const tail = '7  \r\n'
    session.statusChunks = [tail.slice(0, split), tail.slice(split)]
    const send = vi.spyOn(session, 'startSend')

    expect(text(await call(ctx, owner, 'split completion'))).toBe('kept  \ndsh> \n[exit code: 7]')
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[0]).toMatchObject({ text: '', submit: false })
  })

  it.each(['0\t\n', '0\u00a0\n', '0\v\n', '0  ', '0  \r', '0junk\n', ' 0\n', '-1\n', '+1\n', "' + $__s)\n"])(
    'does not accept unsupported completion status %j', async (tail) => {
      const { ctx, owner, stub } = await setup({ backendType: 'stub' })
      await call(ctx, owner, 'warm up')
      const session = stub.sessions[0]!
      session.mode = 'status-tail'
      session.statusChunks = [tail]

      const result = await call(ctx, owner, 'invalid completion')
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('stub send failed')
      expect(session.sends).toBe(3)
    },
  )

  it('reports the exit path when the shell exits between send settlement and the next poll', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'exit-after-send'

    const result = text(await call(ctx, owner, 'exit'))
    expect(result).toContain('[shell exited: code 9]')
    expect(result).toContain('next pwsh call starts from the workspace')
    expect(session.closed).toContain('persistent pwsh shell exited')

    expect(text(await call(ctx, owner, 'Write-Output "$PWD"'))).toBe('hello from stub')
    expect(stub.sessions).toHaveLength(2)
  })

  it('handles inferred idle, incremental completion, shell exit, clipping, and cleanup', async () => {
    const { ctx, owner, stub, fiber } = await setup({
      backendType: 'stub',
      maxOutputChars: 10,
    })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!

    session.mode = 'idle-then-normal'
    expect(text(await call(ctx, owner, 'silent then complete'))).toContain('hello from')

    session.mode = 'incremental-fallback'
    session.scrollback = ''
    expect(text(await call(ctx, owner, 'incremental fallback'))).toContain('increment')

    session.mode = 'prompt-only'
    const promptFallback = text(await call(ctx, owner, 'bad {'))
    expect(promptFallback).toContain('pwsh: synt')

    session.mode = 'prompt-crlf'
    session.scrollback = ''
    const crlfPromptFallback = text(await call(ctx, owner, 'bad {'))
    expect(crlfPromptFallback).toContain('pwsh: synt')

    // Complete command status, including a PowerShell error, preserves the
    // shell so subsequent calls retain the same state.
    expect(session.closed).toEqual([])
    expect(stub.sessions).toHaveLength(1)

    session.mode = 'end-only'
    session.scrollback = ''
    const missingStart = text(await call(ctx, owner, 'recover marker'))
    expect(missingStart).toContain('recovered')
    expect(missingStart).toContain('beginning of this command output was dropped')
    expect(missingStart).toContain('<response clipped>')

    session.mode = 'large'
    expect(text(await call(ctx, owner, 'large'))).toContain('<response clipped>')

    session.mode = 'nonzero'
    expect(text(await call(ctx, owner, 'false'))).toBe('[exit code: 7]')

    session.mode = 'exit'
    const exited = text(await call(ctx, owner, 'exit'))
    expect(exited).toContain('hello from')
    expect(exited).toContain('[shell exited: code 9]')
    expect(exited).not.toContain('[exit code: 9]')
    expect(exited).toContain('next pwsh call starts from the workspace')
    expect(session.closed).toContain('persistent pwsh shell exited')

    await call(ctx, owner, 'new shell')
    expect(stub.sessions).toHaveLength(2)
    const replacement = stub.sessions[1]!
    replacement.mode = 'signal-exit'
    expect(text(await call(ctx, owner, 'kill shell')))
      .toContain('[shell killed by signal: SIGTERM]')

    await call(ctx, owner, 'another shell')
    expect(stub.sessions).toHaveLength(3)
    const externallyClosed = ctx.terminals.list(owner)[0]?.sessionId
    expect(externallyClosed).toBeDefined()
    await ctx.terminals.kill(owner, externallyClosed!, 'external cleanup')
    await fiber.dispose()
    expect(stub.sessions[2]?.closed).toEqual(['external cleanup'])
  })

  it('clips a split surrogate pair instead of leaving a lone half', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 10 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'large'
    // The tenth code unit is the emoji's high surrogate.
    session.largeOutput = `${'x'.repeat(9)}😀tail`

    const rendered = text(await call(ctx, owner, 'emoji'))

    expect(rendered.startsWith(`${'x'.repeat(9)}<response clipped>`)).toBe(true)
    expect(rendered).not.toContain('\uD83D')
  })

  it('waits for status digits after a torn completion marker', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 1_000 })
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.mode = 'torn-status'
    stub.sessions[0]!.scrollback = ''

    expect(text(await call(ctx, owner, 'torn status'))).toBe('hello from stub\n[exit code: 7]')
  })

  it('treats a START fragment without a newline as an incomplete prefix', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.startSend = (request) => {
      const start = emittedMarker(request.text, START_PATTERN)
      const end = emittedMarker(request.text, END_PATTERN)
      session.scrollback = `${start}retained suffix\n${end}0\n`
      return {
        done: Promise.resolve({
          viewport: '', waitReason: 'stdin_read', sessionStatus: session.status(), truncated: false,
        }),
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => false,
      }
    }
    const result = text(await call(ctx, owner, 'torn start'))
    expect(result).toContain('beginning of this command output was dropped')
    expect(result).toContain('retained suffix')
  })

  it('reports a shell exit when the backend has no code or signal', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.mode = 'unknown-exit'

    expect(text(await call(ctx, owner, 'exit without status'))).toContain('[shell exited]')
  })

  it('marks a short missing-prefix result and tolerates exhausted scrollback pages', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 1_000 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!

    session.mode = 'end-only'
    session.scrollback = ''
    expect(text(await call(ctx, owner, 'missing start')))
      .toContain('beginning of this command output was dropped')

    session.mode = 'empty-read'
    expect(text(await call(ctx, owner, 'empty page'))).toContain('hello from stub')

    session.mode = 'stalled-read'
    expect(text(await call(ctx, owner, 'stalled page'))).toContain('hello from stub')

    session.mode = 'empty-page-after-latest'
    expect(text(await call(ctx, owner, 'empty continuation page'))).toContain('hello from stub')
  })

  it('assembles retained output across backward scrollback pages', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 1_000 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'paged-scrollback'
    session.scrollback = 'older one\nolder two\nolder three\nolder four\n'

    expect(text(await call(ctx, owner, 'paged output'))).toBe('hello from stub')
  })

  it('waits for owned completion after errors span multiple polling rounds', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 1_000 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'prompt-after-idle'
    session.scrollback = ''
    const result = text(await call(ctx, owner, 'bad {'))
    expect(result).toContain('partial syntax output')
    expect(result).toContain('pwsh: syntax error')
    expect(result.endsWith('[exit code: 1]')).toBe(true)
    expect(result).not.toContain('stub> ')
    expect(result).not.toContain('DSH_PERSISTENT_PWSH_START')
  })

  it('does not attribute old scrollback truncation to a complete current command', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', maxOutputChars: 1_000 })
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.historyTruncated = true
    const result = text(await call(ctx, owner, 'short command'))
    expect(result).toBe('hello from stub')
    expect(result).not.toContain('<response clipped>')
    expect(result).not.toContain('beginning of this command output was dropped')
  })

  it('closes a timed-out shell and reports bounded partial output', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 10 })
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.mode = 'wait-for-abort'
    const result = await call(ctx, owner, 'hang')
    expect(text(result)).toContain('timed out after 0 seconds or experienced an OOM error')
    expect(text(result)).toContain('partial output')
    expect(text(result)).toContain('next pwsh call starts from the workspace')
    expect(stub.sessions[0]?.closed).toContain('persistent pwsh command timed out')
  })

  it('keeps completed output and status without protocol markers when the hinted send reaches its deadline', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 1_000, eventDrivenReadiness: true })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    const submitted = Promise.withResolvers<TerminalSendRequest>()
    vi.spyOn(session, 'startSend').mockImplementationOnce((request) => {
      const start = emittedMarker(request.text, START_PATTERN)
      const end = emittedMarker(request.text, END_PATTERN)
      const output = `${start}\ncompleted output\n${end}7\n${request.promptAfter ?? ''}\n${session.motd}`
      session.scrollback += output
      const done = new Promise<TerminalSendResult>((resolve) => {
        request.signal?.addEventListener('abort', () => {
          resolve({ viewport: output, waitReason: 'stdin_read', sessionStatus: session.status(), truncated: false })
        }, { once: true })
      })
      submitted.resolve(request)
      return { done, readOutput: () => ({ delta: '', truncated: false }), cancel: () => false }
    })
    vi.useFakeTimers()
    const controller = new AbortController()
    const running = call(ctx, owner, 'completed before prompt readiness', controller.signal)
    let settled = false
    void running.then(() => { settled = true })
    try {
      const request = await submitted.promise
      expect(request.promptAfter).toBeDefined()
      expect(session.scrollback).toContain(`${request.promptAfter}\n`)
      await vi.advanceTimersByTimeAsync(999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const result = await running
      expect(result.isError).not.toBe(true)
      expect(text(result)).toBe([
        'Your command timed out after 1 seconds or experienced an OOM error. Below is partial output:',
        'completed output',
        '[exit code: 7]',
        'The persistent pwsh shell was reset; the next pwsh call starts from the workspace with a fresh current directory and environment.',
      ].join('\n'))
      expect(session.closed).toContain('persistent pwsh command timed out')
    } finally {
      controller.abort(new Error('deadline test cleanup'))
      await running
      vi.useRealTimers()
    }
  })

  it.each([false, true])('keeps only owned fallback output when timeout follows an empty scrollback (END retained: %s)', async (hasEnd) => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 1_000 })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    const submitted = Promise.withResolvers<undefined>()
    session.read = () => ({ text: '', totalLines: 0, lineBegin: 0, lineEnd: 0, truncated: false })
    vi.spyOn(session, 'startSend').mockImplementationOnce((request) => {
      const start = emittedMarker(request.text, START_PATTERN)
      const end = emittedMarker(request.text, END_PATTERN)
      const delta = `${start}\nowned output\n${hasEnd ? `${end}7\n${session.motd}` : ''}`
      const done = new Promise<TerminalSendResult>((resolve) => {
        request.signal?.addEventListener('abort', () => {
          resolve({ viewport: '', waitReason: 'stdin_read', sessionStatus: session.status(), truncated: false })
        }, { once: true })
      })
      submitted.resolve(undefined)
      return { done, readOutput: () => ({ delta, truncated: false }), cancel: () => false }
    })
    vi.useFakeTimers()
    const controller = new AbortController()
    const running = call(ctx, owner, 'report partial output', controller.signal)
    try {
      await submitted.promise
      await vi.advanceTimersByTimeAsync(1_000)
      const result = text(await running)
      expect(result).toContain('Below is partial output:\nowned output\n')
      expect(result).not.toMatch(/DSH_PERSISTENT_PWSH|stub>/u)
      expect(session.closed).toContain('persistent pwsh command timed out')
    } finally {
      controller.abort(new Error('deadline test cleanup'))
      await running
      vi.useRealTimers()
    }
  })

  it.each(['wait-for-abort', 'end-on-abort'] as const)(
    'cancels %s work, resets the shell, and releases a queued call',
    async (mode) => {
      const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 5_000 })
      await call(ctx, owner, 'warm up')
      stub.sessions[0]!.mode = mode
      const controller = new AbortController()
      const cancelled = call(ctx, owner, 'hang', controller.signal)
      const queued = call(ctx, owner, 'after cancellation')
      try {
        await expect.poll(() => stub.sessions[0]!.sends).toBe(2)
        controller.abort({ kind: 'user' })

        const result = await cancelled
        expect(result).toMatchObject({
          isError: true,
          error: { message: 'tool call aborted', info: { name: 'AbortError', code: 'ABORTED' } },
        })
        expect(text(result)).toBe('Error: tool call aborted')
        expect(text(await queued)).toBe('hello from stub')
        expect(stub.sessions[0]?.closed).toContain('persistent pwsh command aborted')
        expect(stub.sessions).toHaveLength(2)
      } finally {
        controller.abort({ kind: 'user' })
        await Promise.all([cancelled, queued])
      }
    },
  )

  it('settles an aborted queued call without sending it to a replacement shell', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' })
    await call(ctx, owner, 'warm up')
    const session = stub.sessions[0]!
    session.mode = 'wait-for-abort'
    const runningController = new AbortController()
    // Dispatch observation distinguishes the tool's queue from cancellation before tool entry.
    const execute = vi.spyOn(ctx.tools.get('pwsh', owner)!, 'execute')
    const queuedController = new AbortController()
    const running = call(ctx, owner, 'hang', runningController.signal)
    const queued = call(ctx, owner, 'never sent', queuedController.signal)
    try {
      await expect.poll(() => session.sends).toBe(2)
      await expect.poll(() => execute.mock.calls.length).toBe(2)
      queuedController.abort({ kind: 'user' })
      runningController.abort({ kind: 'user' })
      const result = await queued
      expect(text(result)).toBe('Error: tool call aborted')
      expect(result.error?.info).toEqual({ name: 'AbortError', code: 'ABORTED' })
      expect(session.sends).toBe(2)
      expect(stub.sessions).toHaveLength(1)
      expect(session.closed).toContain('persistent pwsh command aborted')
    } finally {
      runningController.abort({ kind: 'user' })
      queuedController.abort({ kind: 'user' })
      await Promise.all([running, queued])
    }
  })


  it('settles cancellation during the first spawn and releases queued work', async () => {
    const { ctx, owner, stub } = await setup()
    const started = Promise.withResolvers<undefined>()
    const finishSpawn = Promise.withResolvers<undefined>()
    const spawn = stub.backend.spawn.bind(stub.backend)
    vi.spyOn(stub.backend, 'spawn').mockImplementationOnce(async (spec) => {
      started.resolve(undefined)
      await finishSpawn.promise
      spec.signal?.throwIfAborted()
      return spawn(spec)
    })
    const controller = new AbortController()
    const cancelled = call(ctx, owner, 'never started', controller.signal)
    const queued = call(ctx, owner, 'after cancellation')
    try {
      await started.promise
      controller.abort({ kind: 'user' })
      finishSpawn.resolve(undefined)
      const result = await cancelled
      expect(text(result)).toBe('Error: tool call aborted')
      expect(result.error?.info).toEqual({ name: 'AbortError', code: 'ABORTED' })
      expect(text(await queued)).toBe('hello from stub')
      expect(stub.sessions).toHaveLength(1)
    } finally {
      controller.abort({ kind: 'user' })
      finishSpawn.resolve(undefined)
      await Promise.all([cancelled, queued])
    }
  })

  it('waits for rollback when a cancelled spawn returns a shell', async () => {
    const { ctx, owner, stub } = await setup()
    const started = Promise.withResolvers<undefined>()
    const finishSpawn = Promise.withResolvers<TerminalBackendSession>()
    const closing = Promise.withResolvers<undefined>()
    const finishClose = Promise.withResolvers<undefined>()
    const session = new StubTerminalSession('normal')
    const close = session.close.bind(session)
    vi.spyOn(session, 'close').mockImplementation(async (reason) => {
      closing.resolve(undefined)
      await finishClose.promise
      await close(reason)
    })
    vi.spyOn(stub.backend, 'spawn').mockImplementationOnce(() => {
      started.resolve(undefined)
      return finishSpawn.promise
    })
    const controller = new AbortController()
    let settled = false
    const cancelled = call(ctx, owner, 'never initialized', controller.signal).then((result) => {
      settled = true
      return result
    })
    try {
      await started.promise
      controller.abort({ kind: 'user' })
      finishSpawn.resolve(session)
      await closing.promise
      expect(settled).toBe(false)
      expect(session.sends).toBe(0)
      finishClose.resolve(undefined)
      const result = await cancelled
      expect(text(result)).toBe('Error: tool call aborted')
      expect(result.error?.info?.code).toBe('ABORTED')
      expect(session.closed).toContain('PTY spawn rolled back')
      expect(ctx.terminals.list(owner)).toEqual([])
    } finally {
      controller.abort({ kind: 'user' })
      finishSpawn.resolve(session)
      finishClose.resolve(undefined)
      await cancelled
    }
  })

  it.each(['command', 'cleanup'] as const)('preserves a distinct %s failure during cancellation', async (phase) => {
    const { ctx, owner } = await setup()
    await call(ctx, owner, 'warm up')
    const controller = new AbortController()
    const failure = new Error(`${phase} failed`)
    vi.spyOn(ctx.terminals, 'startSend').mockImplementationOnce(() => {
      controller.abort({ kind: 'user' })
      throw phase === 'cleanup' ? new Error('send failed') : failure
    })
    if (phase === 'cleanup') vi.spyOn(ctx.terminals, 'kill').mockRejectedValueOnce(failure)
    const result = await call(ctx, owner, 'fails', controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toBe(`Error: ${phase} failed`)
    expect(result.error?.info?.code).not.toBe('ABORTED')
  })

  it('keeps a spawn deadline failure distinct from caller cancellation', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub', timeoutMs: 10 })
    const spawn = stub.backend.spawn.bind(stub.backend)
    vi.spyOn(stub.backend, 'spawn').mockImplementationOnce(async (spec) => {
      await new Promise<void>((resolve) => { spec.signal!.addEventListener('abort', () => { resolve() }, { once: true }) })
      spec.signal?.throwIfAborted()
      return spawn(spec)
    })
    const controller = new AbortController()
    const result = await call(ctx, owner, 'never started', controller.signal)
    expect(controller.signal.aborted).toBe(false)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('PERSISTENT_PWSH_TIMEOUT')
    expect(result.error?.info?.code).not.toBe('ABORTED')
    expect(stub.sessions).toEqual([])
  })

  it('clears a failed spawn without trying to close an unpublished shell', async () => {
    const { ctx, owner, stub } = await setup({ backendType: 'stub' }, 'spawn-error')
    expect((await call(ctx, owner, 'pwd')).isError).toBe(true)
    expect(stub.sessions).toHaveLength(0)
  })

  it('resets a cached shell after startSend fails', async () => {
    const { ctx, owner, stub } = await setup()
    await call(ctx, owner, 'warm up')
    stub.sessions[0]!.mode = 'send-error'
    expect((await call(ctx, owner, 'fails')).isError).toBe(true)
    expect(stub.sessions[0]?.closed).toContain('persistent pwsh send failed')
    expect(text(await call(ctx, owner, 'recovers'))).toBe('hello from stub')
    expect(stub.sessions).toHaveLength(2)
  })

  it('cancels and awaits a pending shell spawn when the plugin is disposed', async () => {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    contexts.push(ctx)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(TerminalSessionService)
    const spawnStarted = Promise.withResolvers<undefined>()
    const spawnAborted = Promise.withResolvers<undefined>()
    ctx.terminals.registerBackend({
      type: 'slow',
      spawn: spec => new Promise((_resolve, reject) => {
        spawnStarted.resolve(undefined)
        spec.signal?.addEventListener('abort', () => {
          spawnAborted.resolve(undefined)
          const reason: unknown = spec.signal?.reason
          reject(reason instanceof Error
            ? reason
            : new Error('slow PTY spawn aborted', { cause: reason }))
        }, { once: true })
      }),
    })
    const fiber = await ctx.plugin(ToolPwshPersistent, { backendType: 'slow' })
    const owner = await agent(ctx, '/workspace')
    const running = call(ctx, owner, 'pwd')
    await spawnStarted.promise
    await fiber.dispose()
    await spawnAborted.promise
    expect((await running).isError).toBe(true)
    expect(ctx.terminals.list(owner)).toEqual([])
  })

  it('rejects invalid config and invalid calls', async () => {
    const { ctx, owner, stub } = await setup()
    expect(await call(ctx, undefined, 'pwd')).toMatchObject({
      isError: true,
      error: { info: { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' } },
    })
    const blank = await call(ctx, owner, ' ')
    expect(text(blank)).toContain('command must be a non-empty string')
    expect(blank).toMatchObject({ isError: true, error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })

    const controller = new AbortController()
    controller.abort(new Error('caller stopped'))
    expect((await call(ctx, owner, 'pwd', controller.signal)).isError).toBe(true)
    expect(stub.sessions).toHaveLength(0)

    expect(() => {
      ToolPwshPersistent.apply(new Context(), { backendType: '' })
    }).toThrow('backendType must be non-empty')
    expect(() => {
      ToolPwshPersistent.apply(new Context(), { timeoutMs: 0 })
    }).toThrow('timeoutMs must be a positive safe integer')
    expect(() => {
      ToolPwshPersistent.apply(new Context(), { maxOutputChars: 0 })
    }).toThrow('maxOutputChars must be a positive safe integer')
    expect(() => {
      ToolPwshPersistent.apply(new Context(), { description: ' ' })
    }).toThrow('description must be non-empty')
  })
})
