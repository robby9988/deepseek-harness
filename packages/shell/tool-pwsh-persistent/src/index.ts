/* jscpd:ignore-start -- deliberate mirror of tool-bash-persistent (persistent-pty note 2026-08-11-pwsh-persistent-pty):
   the PowerShell counterpart shares the session registry, polling loop, and reset contract by design. */
/**
 * Model-facing persistent `pwsh` tool over the owner-scoped PTY seam.
 * @module @deepseek-ai/dsh-tool-pwsh-persistent
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { TextRetainer, truncateWithoutSplittingSurrogatePair } from '@deepseek-ai/dsh-output-retention'
import type { TerminalReadResult, TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { PersistentPwshCommand } from './events.ts'
import { executePipeFallback, terminalWasUnavailable } from './pipe-fallback.ts'
import { registerWindowsSudo } from './windows-sudo.ts'

export type { PersistentPwshCommand } from './events.ts'

// TODO: Replace the file-search advice; arbitrary command output need not come from a searchable file.
const TRUNCATED_MESSAGE = '<response clipped><NOTE>To save on context only part of this file has been shown to you. You should retry this tool after you have searched inside the file with Select-String in order to find the line numbers of what you are looking for.</NOTE>'
const LOST_PREFIX_MESSAGE = '<response clipped><NOTE>The beginning of this command output was dropped by the terminal scrollback limit. The following text is the earliest retained output.</NOTE>\n'
const SHELL_RESET_MESSAGE = 'The persistent pwsh shell was reset; the next pwsh call starts from the workspace with a fresh current directory and environment.'
const TIMEOUT_CODE = 'PERSISTENT_PWSH_TIMEOUT'
// One page is enough to find a just-emitted completion marker; the full
// scrollback is assembled only when a command settles or needs partial output.
const SCROLLBACK_PAGE_LINES = 1_000
const POLL_INTERVAL_MS = 25

const DEFAULT_DESCRIPTION = 'Run commands in a persistent PowerShell shell. State, including the current directory and exported environment variables, persists across calls for this agent.'

interface ResolvedConfig {
  backendType: string
  timeoutMs: number
  maxOutputChars: number
  description: string
  pipeFallback: boolean
  enableSudo: boolean
  eventDrivenReadiness: boolean
}

interface CommandMarkers {
  start: string
  end: string
  promptAnchor?: string
}

interface RetainedOutput {
  text: string
  truncated: boolean
}

interface CapturedOutput {
  text: string
  incomplete: boolean
  clipped?: boolean
  exitCode?: number
}

/** Bounded prefix and completion suffix for one command's fallback output. */
class FallbackOutput {
  private readonly headBytes: number
  private readonly tailBytes: number
  private head: TextRetainer
  private tail: TextRetainer
  private startCarry = ''
  private started = false
  private upstreamTruncated = false

  constructor(private readonly marker: CommandMarkers, maxOutputChars: number) {
    // A UTF-16 code unit needs at most three UTF-8 bytes. The additional
    // window holds both marker strings, a numeric status, and line endings.
    const framingBytes = Buffer.byteLength(marker.start + marker.end) + 32
    this.headBytes = maxOutputChars * 3 + framingBytes
    this.tailBytes = maxOutputChars * 3 + framingBytes
    this.head = new TextRetainer({ kind: 'head', maxBytes: this.headBytes })
    this.tail = new TextRetainer({ kind: 'tail', maxBytes: this.tailBytes })
  }

  push(text: string, truncated: boolean): void {
    this.upstreamTruncated ||= truncated
    if (!this.started) {
      const pending = this.startCarry + text
      const start = pending.indexOf(this.marker.start)
      if (start >= 0) {
        this.started = true
        this.startCarry = ''
        // Echo before START must not consume the command output's prefix.
        this.head = new TextRetainer({ kind: 'head', maxBytes: this.headBytes })
        this.tail = new TextRetainer({ kind: 'tail', maxBytes: this.tailBytes })
        text = pending.slice(start)
      } else {
        this.startCarry = pending.slice(-(this.marker.start.length - 1))
      }
    }
    this.head.push(text)
    this.tail.push(text)
  }

  read(): RetainedOutput {
    const head = this.head.finish()
    if (!head.truncated) return { text: head.text, truncated: this.upstreamTruncated }
    // NUL prevents joining incomplete marker/status fragments across omitted
    // bytes. The retained prefix exceeds the rendered character allowance,
    // so this separator never reaches the clipped model-visible result.
    return { text: head.text + '\0' + this.tail.finish().text, truncated: true }
  }
}

interface PersistentShell {
  readonly id: TerminalSessionId
  fresh: boolean
}

interface PersistentShells {
  get(owner: Agent, signal: AbortSignal): Promise<PersistentShell>
  reset(owner: Agent, reason: string, expected?: TerminalSessionId): Promise<void>
}

function maybeTruncate(content: string, maxOutputChars: number, incomplete = false): string {
  if (content.length <= maxOutputChars && !incomplete) return content
  return content.length <= maxOutputChars
    ? content + TRUNCATED_MESSAGE
    : truncateWithoutSplittingSurrogatePair(content, maxOutputChars) + TRUNCATED_MESSAGE
}

function markers(eventDrivenReadiness: boolean): CommandMarkers {
  const nonce = randomUUID()
  return {
    start: `__DSH_PERSISTENT_PWSH_START_${nonce}__`,
    end: `__DSH_PERSISTENT_PWSH_END_${nonce}:`,
    ...eventDrivenReadiness ? { promptAnchor: `__DSH_PERSISTENT_PWSH_READY_${nonce}__` } : {},
  }
}

/**
 * Escape a command body for embedding in the wrapper's double-quoted string.
 * Backtick escapes keep every character literal: backtick first so the
 * escapes this function inserts are never re-escaped, `$` so no expansion
 * happens at wrapper construction, and `\r\n`/ESC so multi-line commands and
 * raw control bytes ride one physical input line without PSReadLine mangling.
 * @param value - the model's PowerShell command text.
 * @returns the escaped double-quoted-string body.
 */
function quoteForPwsh(value: string): string {
  return value
    .replaceAll('`', '``')
    .replaceAll('"', '`"')
    .replaceAll('$', '`$')
    .replaceAll('\r', '')
    .replaceAll('\n', '`n')
    .replaceAll('\x1b', '`e')
}

function wrapCommand(command: string, marker: CommandMarkers): string {
  // PSReadLine can return to a kernel stdin wait while still consuming and
  // redrawing this input. Build marker strings from separate literals so no
  // source echo, including a partial redraw, contains an emitted marker.
  const prefix = '__DSH_PERSISTENT_PWSH_'
  const start = `'${prefix}' + '${marker.start.slice(prefix.length)}'`
  const end = `'${prefix}' + '${marker.end.slice(prefix.length)}'`
  const body = quoteForPwsh(command)
  const anchor = marker.promptAnchor
  const ready = anchor === undefined ? '' : `; Write-Output ('${prefix}' + '${anchor.slice(prefix.length)}')`
  return `Write-Output (${start}); $LASTEXITCODE = $null; $__s = 1; try { Invoke-Expression "${body}"; $__ok = $? } catch { $__ok = $false }; if ($null -ne $LASTEXITCODE) { $__s = [int]$LASTEXITCODE } else { $__s = if ($__ok) { 0 } else { 1 } }; Write-Output (${end} + $__s)${ready}`
}

function trimTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '')
}

/** Offset after an emitted START line; source echo never contains this whole marker. */
function outputStart(text: string, marker: CommandMarkers, before = text.length): number | undefined {
  const position = text.lastIndexOf(marker.start, before)
  if (position < 0) return undefined
  const after = position + marker.start.length
  const newline = /^ *\r?\n/.exec(text.slice(after))?.[0]
  return newline === undefined ? undefined : after + newline.length
}

function commandOutput(
  snapshot: RetainedOutput,
  marker: CommandMarkers,
  wrapper: string,
): CapturedOutput | undefined {
  const text = snapshot.text
  const end = text.lastIndexOf(marker.end)
  if (end < 0) return undefined
  // Terminal padding belongs to the status line, not to captured command output.
  const status = /^(\d+) *\r?\n/.exec(text.slice(end + marker.end.length))?.[1]
  if (status === undefined) return undefined
  const start = outputStart(text, marker, end)
  let captured = text.slice(start ?? 0, end)
  // A missing retained START can leave an earlier submitted line in the
  // snapshot; remove its exact source without treating it as command output.
  captured = captured.replaceAll(wrapper, '')
  return {
    text: captured.replace(/\r?\n$/, ''),
    incomplete: start === undefined,
    exitCode: Number(status),
  }
}

function partialOutput(
  snapshot: RetainedOutput,
  marker: CommandMarkers,
  wrapper: string,
  fallback: string,
  fallbackTruncated = false,
): CapturedOutput {
  if (marker.promptAnchor !== undefined) {
    const complete = commandOutput(snapshot, marker, wrapper)
    if (complete !== undefined) return complete
  }
  const start = outputStart(snapshot.text, marker)
  if (start !== undefined) {
    return {
      text: trimTrailingNewline(snapshot.text.slice(start)),
      incomplete: false,
    }
  }
  const fallbackStart = outputStart(fallback, marker)
  // Until the owned START arrives, retained bytes may be only input echo or
  // a previous command's prompt. Neither is output of this invocation.
  if (fallbackStart === undefined) return { text: '', incomplete: false }
  const afterStart = fallback.slice(fallbackStart)
  const fallbackEnd = afterStart.lastIndexOf(marker.end)
  const beforeEnd = fallbackEnd < 0 ? afterStart : afterStart.slice(0, fallbackEnd)
  return {
    text: trimTrailingNewline(beforeEnd.replaceAll(wrapper, '')),
    incomplete: false,
    clipped: fallbackTruncated,
  }
}

async function pause(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
}

function nextScrollbackOffset(page: TerminalReadResult, offset: number): number | undefined {
  if (page.text.length === 0 || page.lineEnd <= offset) return undefined
  return page.lineEnd
}

function retainedScrollback(
  ctx: Context,
  owner: Agent,
  id: TerminalSessionId,
  latest = ctx.terminals.read(owner, id, { offset: 0, count: SCROLLBACK_PAGE_LINES }),
): RetainedOutput {
  const pages: string[] = latest.text.length === 0 ? [] : [latest.text]
  let offset = latest.lineEnd
  let truncated = latest.truncated
  while (true) {
    if (offset >= latest.totalLines) break
    const page = ctx.terminals.read(owner, id, { offset, count: SCROLLBACK_PAGE_LINES })
    truncated ||= page.truncated
    if (page.text.length > 0) pages.unshift(page.text)
    const next = nextScrollbackOffset(page, offset)
    if (next === undefined || next >= page.totalLines) break
    offset = next
  }
  return { text: pages.join('\n'), truncated }
}

function renderCaptured(output: CapturedOutput, maxOutputChars: number): string {
  const rendered = maybeTruncate(output.text, maxOutputChars, output.incomplete || output.clipped === true)
  const withPrefix = output.incomplete && output.text.length > 0
    ? LOST_PREFIX_MESSAGE + rendered
    : rendered
  const marker = output.exitCode !== undefined && output.exitCode !== 0
    ? `[exit code: ${output.exitCode}]`
    : undefined
  return appendStatusMarker(withPrefix, marker)
}

function appendStatusMarker(content: string, marker: string | undefined): string {
  if (marker === undefined) return content
  return content.length === 0 ? marker : `${content}\n${marker}`
}

function renderShellExitStatus(
  content: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): string {
  const marker = signal !== null
    ? `[shell killed by signal: ${signal}]`
    : exitCode !== null
      ? `[shell exited: code ${exitCode}]`
      : '[shell exited]'
  return appendStatusMarker(content, marker)
}

/**
 * Render the exited-session result, reset the owner's shell, and reset the
 * message that tells the model the next call starts fresh.
 * @param shells - the owner-scoped registry to reset.
 * @param status - the exited session status (exit code and signal).
 * @returns the complete model-facing result.
 */
async function respondToSessionExit(
  ctx: Context,
  shells: PersistentShells,
  owner: Agent,
  id: TerminalSessionId,
  status: { exitCode: number | null; signal: NodeJS.Signals | null },
  marker: CommandMarkers,
  wrapped: string,
  fallback: string,
  fallbackTruncated: boolean,
  config: ResolvedConfig,
): Promise<string> {
  const snapshot = retainedScrollback(ctx, owner, id)
  await shells.reset(owner, 'persistent pwsh shell exited')
  return [
    renderShellExitStatus(
      renderCaptured(partialOutput(snapshot, marker, wrapped, fallback, fallbackTruncated), config.maxOutputChars),
      status.exitCode,
      status.signal,
    ),
    SHELL_RESET_MESSAGE,
  ].filter(part => part.length > 0).join('\n')
}

function persistentShells(ctx: Context, config: ResolvedConfig): PersistentShells {
  const pending = new WeakMap<Agent, Promise<PersistentShell>>()
  const live = new Map<Agent, TerminalSessionId>()
  const creating = new Set<Promise<PersistentShell>>()
  const ownerCleanupInstalled = new WeakSet<Agent>()
  const lifecycle = new AbortController()

  const close = async (owner: Agent, id: TerminalSessionId, reason: string): Promise<void> => {
    const results = await Promise.allSettled([
      ctx.terminals.list(owner).some(snapshot => snapshot.sessionId === id)
        ? ctx.terminals.kill(owner, id, reason)
        : Promise.resolve(false),
      ctx.parallel(scopeTarget(ctx.tools, owner), 'pwsh-persistent/session-close', owner, id),
    ])
    const failures: unknown[] = []
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'persistent PowerShell cleanup failed')
  }

  ctx.effect(() => async () => {
    lifecycle.abort(new Error('tool-pwsh-persistent disposed during shell creation'))
    await Promise.allSettled([...creating])
    const closing = [...live].map(async ([owner, id]) => { await close(owner, id, 'tool-pwsh-persistent disposed') })
    await Promise.all(closing)
    live.clear()
  }, 'tool-pwsh-persistent shell cleanup')

  const reset = async (owner: Agent, reason: string, expected?: TerminalSessionId): Promise<void> => {
    if (expected !== undefined && live.get(owner) !== expected) return
    pending.delete(owner)
    const id = live.get(owner)
    live.delete(owner)
    if (id !== undefined) await close(owner, id, reason)
  }

  const get = (owner: Agent, signal: AbortSignal): Promise<PersistentShell> => {
    const existing = pending.get(owner)
    if (existing !== undefined) return existing
    const combinedSignal = AbortSignal.any([signal, lifecycle.signal])
    const creation = (async () => {
      try {
        const cwd = await ctx.workingDirectory.ensure(owner, combinedSignal)
        const spawned = await ctx.terminals.spawn(owner, {
          type: config.backendType,
          cwd,
        }, combinedSignal)
        live.set(owner, spawned.sessionId)
        if (!ownerCleanupInstalled.has(owner)) {
          ownerCleanupInstalled.add(owner)
          owner.ctx.effect(() => () => {
            pending.delete(owner)
            live.delete(owner)
          }, 'tool-pwsh-persistent owner cache cleanup')
        }
        return { id: spawned.sessionId, fresh: true }
      } catch (error: unknown) {
        await reset(owner, 'persistent pwsh initialization failed')
        throw error
      }
    })()
    const tracked = creation.finally(() => {
      creating.delete(tracked)
    })
    creating.add(tracked)
    pending.set(owner, tracked)
    return tracked
  }

  return { get, reset }
}

async function executeCommand(
  ctx: Context,
  shells: PersistentShells,
  owner: Agent,
  command: string,
  config: ResolvedConfig,
  exec: ToolRunContext,
): Promise<string> {
  using commandDeadline = deadline(exec.signal, config.timeoutMs, TIMEOUT_CODE)
  let shell: PersistentShell
  try {
    shell = await shells.get(owner, commandDeadline.signal)
  } catch (error: unknown) {
    // Initialization owns rollback; only this caller's cancellation becomes ABORTED.
    if (exec.signal.aborted && error === exec.signal.reason) return ''
    if (config.pipeFallback && terminalWasUnavailable(error)) {
      return maybeTruncate(await executePipeFallback(ctx, owner, command, config.timeoutMs, commandDeadline.signal), config.maxOutputChars)
    }
    throw error
  }
  const fresh = shell.fresh
  shell.fresh = false
  let preparing = true
  const synchronize = (script: string, signal?: AbortSignal): Promise<string> => {
    if (!preparing) throw new ToolContextUnavailableError('PowerShell synchronization is only available before command delegation')
    commandDeadline.signal.throwIfAborted()
    const preparationSignal = signal === undefined ? commandDeadline.signal : AbortSignal.any([commandDeadline.signal, signal])
    return executeInSession(ctx, shells, owner, shell.id, script, config, preparationSignal)
  }
  const run: PersistentPwshCommand = {
    owner, sessionId: shell.id, exec, signal: commandDeadline.signal, fresh,
    initialize: (script, signal) => {
      if (!fresh || !preparing) throw new ToolContextUnavailableError('PowerShell initialization is only available before the first command')
      return synchronize(script, signal)
    },
    synchronize,
    reset: reason => shells.reset(owner, reason, shell.id),
  }
  try {
    return await ctx.waterfall(scopeTarget(ctx.tools, owner), 'pwsh-persistent/command', run, () => {
      preparing = false
      return executeInSession(ctx, shells, owner, shell.id, command, config, commandDeadline.signal)
    })
  } finally {
    preparing = false
  }
}

async function executeInSession(
  ctx: Context,
  shells: PersistentShells,
  owner: Agent,
  id: TerminalSessionId,
  command: string,
  config: ResolvedConfig,
  signal: AbortSignal,
): Promise<string> {
  const marker = markers(config.eventDrivenReadiness)
  const wrapped = wrapCommand(command, marker)
  const isAborted = (): boolean => signal.aborted
  let first = true
  const incrementalFallback = new FallbackOutput(marker, config.maxOutputChars)
  let viewportFallback: FallbackOutput | undefined
  let fallback = ''
  let fallbackTruncated = false

  const completed = (): CapturedOutput | undefined => {
    const latest = ctx.terminals.read(owner, id, { offset: 0, count: SCROLLBACK_PAGE_LINES })
    if (latest.text.includes(marker.end)) {
      const captured = commandOutput(retainedScrollback(ctx, owner, id, latest), marker, wrapped)
      if (captured !== undefined) return captured
    }
    for (const retained of [incrementalFallback.read(), viewportFallback?.read()]) {
      if (retained === undefined || !retained.text.includes(marker.end)) continue
      const captured = commandOutput(retained, marker, wrapped)
      if (captured !== undefined) return { ...captured, clipped: retained.truncated }
    }
    return undefined
  }

  const interrupted = async (): Promise<string> => {
    const timedOut = timeoutOf(signal, TIMEOUT_CODE)
    if (timedOut !== undefined) {
      const snapshot = retainedScrollback(ctx, owner, id)
      const partial = renderCaptured(
        partialOutput(snapshot, marker, wrapped, fallback, fallbackTruncated),
        config.maxOutputChars,
      )
      await shells.reset(owner, 'persistent pwsh command timed out')
      return [
        // TODO: Report a timeout only; this signal does not establish an OOM.
        `Your command timed out after ${Math.round(timedOut.timeoutMs / 1000)} seconds or experienced an OOM error. Below is partial output:`,
        partial,
        SHELL_RESET_MESSAGE,
      ].join('\n')
    }
    await shells.reset(owner, 'persistent pwsh command aborted')
    // ToolRuntime publishes ABORTED after this cancelled invocation settles.
    return ''
  }

  while (true) {
    if (isAborted()) return await interrupted()
    // Output can arrive after an early backend settlement and before the next
    // empty read. Consume the owned completion without waiting for another
    // terminal-readiness transition that may already have happened.
    if (!first) {
      const complete = completed()
      if (complete !== undefined) return renderCaptured(complete, config.maxOutputChars)
    }
    // A fast exit may settle a send before the exit event reaches the
    // session. Re-observe status before another empty read can be submitted.
    const status = ctx.terminals.list(owner).find(session => session.sessionId === id)?.status
    if (status?.kind === 'exited') {
      return await respondToSessionExit(
        ctx, shells, owner, id, status, marker, wrapped, fallback, fallbackTruncated, config,
      )
    }
    let operation
    let result
    try {
      operation = ctx.terminals.startSend(owner, id, {
        text: first ? wrapped : '',
        submit: first,
        signal,
        ...marker.promptAnchor === undefined ? {} : { promptAfter: marker.promptAnchor },
      })
      first = false
      result = await operation.done
    } catch (error: unknown) {
      await shells.reset(owner, 'persistent pwsh send failed')
      throw error
    }
    const incremental = operation.readOutput()
    if (incremental.delta.length > 0) {
      incrementalFallback.push(incremental.delta, incremental.truncated)
    } else if (result.viewport.length > 0) {
      // A viewport is a snapshot, not evidence of newly received bytes. Keep
      // only its latest bounded value, independently of the actual deltas.
      viewportFallback = new FallbackOutput(marker, config.maxOutputChars)
      viewportFallback.push(result.viewport, result.truncated)
    }
    const accumulated = incrementalFallback.read()
    const retained = outputStart(accumulated.text, marker) !== undefined
      ? accumulated
      : viewportFallback?.read() ?? accumulated
    fallback = retained.text
    fallbackTruncated = retained.truncated
    if (isAborted()) return await interrupted()
    const complete = completed()
    if (complete !== undefined) return renderCaptured(complete, config.maxOutputChars)
    if (result.sessionStatus.kind === 'exited') {
      return await respondToSessionExit(
        ctx, shells, owner, id, result.sessionStatus, marker, wrapped, fallback, fallbackTruncated, config,
      )
    }
    // A kernel stdin wait may occur while PowerShell is still executing, even
    // after START. This noninteractive tool waits for its END status, exit, or
    // deadline; backend readiness alone never completes a model command.
    await pause()
  }
}

/**
 * Register the model-facing persistent `pwsh` tool.
 * @param ctx - plugin context carrying tools and the owner-scoped PTY service.
 * @param config - selected PTY backend and command deadline.
 */
function registerPersistentPwsh(ctx: Context, config: ResolvedConfig): void {
  const shells = persistentShells(ctx, config)
  const queues = new WeakMap<Agent, Promise<void>>()

  const serialized = async <T>(owner: Agent, operation: () => Promise<T>): Promise<T> => {
    const prior = queues.get(owner) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    queues.set(owner, tail)
    try {
      return await run
    } finally {
      if (queues.get(owner) === tail) queues.delete(owner)
    }
  }

  ctx.tools.register(defineTool({
    name: 'pwsh',
    description: config.description,
    parameters: {
      command: {
        type: 'string',
        required: true,
        description: 'The PowerShell command to run. Relative path is preferred in the command.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      if (args.command.trim().length === 0) throw new ToolArgsError(['command must be a non-empty string'])
      const owner = exec.agent
      if (owner === undefined) throw new ToolContextUnavailableError('pwsh requires an owning agent session')
      return serialized(owner, async () => {
        if (exec.signal.aborted) return '' // ToolRuntime publishes ABORTED after settlement.
        return executeCommand(ctx, shells, owner, args.command, config, exec)
      })
    },
    presentCall: args => ({ card: 'terminal', title: args.command }),
  }))
  if (config.enableSudo) {
    registerWindowsSudo(ctx,
      (owner, command, exec) => executeCommand(ctx, shells, owner, command, { ...config, pipeFallback: false }, exec),
      serialized,
    )
  }
}

export const name = 'tool-pwsh-persistent'
export const inject = ['tools', 'terminals', 'workingDirectory']

/** Configuration for the persistent pwsh tool. */
export interface Config {
  /** PTY backend used for each owner-isolated persistent shell (default `shell`). */
  backendType?: string
  /** Wall-clock limit for one command (default 300000). */
  timeoutMs?: number
  /** Maximum returned command-output characters before clipping (default 16000). */
  maxOutputChars?: number
  /** Model-facing tool description; deployments may describe their environment. */
  description?: string
  /** Explicit one-shot fallback through a composed PowerShell ctx.shell when no PTY can be loaded; default false. */
  pipeFallback?: boolean
  /** Advertise approval-gated Windows inline sudo while approval, subprocess and sandboxPolicy are available; default false. */
  enableSudo?: boolean
  /** Skip the prompt idle fence after verified per-command readiness (default false). */
  eventDrivenReadiness?: boolean
}

/** Runtime configuration schema for the persistent pwsh tool. */
export const Config: z<Config> = z.object({
  backendType: z.string().default('shell'),
  timeoutMs: z.number().default(300_000),
  maxOutputChars: z.number().default(16_000),
  description: z.string().default(DEFAULT_DESCRIPTION),
  pipeFallback: z.boolean().default(false),
  enableSudo: z.boolean().default(false),
  eventDrivenReadiness: z.boolean().default(false),
})

/** Register one owner-scoped persistent `pwsh` tool. */
export function apply(ctx: Context, config: Config): void {
  const resolved: ResolvedConfig = {
    backendType: config.backendType ?? 'shell',
    timeoutMs: config.timeoutMs ?? 300_000,
    maxOutputChars: config.maxOutputChars ?? 16_000,
    description: config.description ?? DEFAULT_DESCRIPTION,
    pipeFallback: config.pipeFallback ?? false,
    enableSudo: config.enableSudo ?? false,
    eventDrivenReadiness: config.eventDrivenReadiness ?? false,
  }
  if (resolved.backendType.trim().length === 0) {
    throw new Error('tool-pwsh-persistent: backendType must be non-empty')
  }
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0) {
    throw new Error('tool-pwsh-persistent: timeoutMs must be a positive safe integer')
  }
  if (!Number.isSafeInteger(resolved.maxOutputChars) || resolved.maxOutputChars <= 0) {
    throw new Error('tool-pwsh-persistent: maxOutputChars must be a positive safe integer')
  }
  if (resolved.description.trim().length === 0) {
    throw new Error('tool-pwsh-persistent: description must be non-empty')
  }
  registerPersistentPwsh(ctx, resolved)
}

/* jscpd:ignore-end */
