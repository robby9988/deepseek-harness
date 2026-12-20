/** Optional Windows PowerShell discovery with command-scoped MCP execution. @module */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { McpToolDirectory } from '@deepseek-ai/dsh-mcp-client'
import type { PersistentPwshCommand } from '@deepseek-ai/dsh-tool-pwsh-persistent'
import type { TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { createMcpPwshGateway, type McpPwshGateway } from './gateway.ts'
import { McpPwshTransportError, McpPwshUnavailableError } from './error.ts'
import { startRelay, type McpPwshRelay } from './relay.ts'
import { providerScript } from './scripts/provider.ts'

export { McpPwshTransportError, McpPwshUnavailableError } from './error.ts'

/** Loader name for the optional Windows adapter. */
export const name = 'mcp-pwsh'
/** The host owns subprocesses and tool policy; PowerShell receives no MCP client. */
export const inject = ['tools', 'subprocess']

/** Deployment-selected discovery mode and bounded local relay resources. */
export interface Config {
  /** Host-reviewed server/raw-name allowlist for read-only calls that need no extra bridge approval; default empty. */
  trustedReadOnlyTools?: Record<string, string[]>
  /** `legacy` leaves the existing search/load tools and shell unchanged. */
  discoveryMode?: 'filesystem' | 'legacy'
  /** Trusted host-side Windows PowerShell executable (default powershell.exe). */
  relayCommand?: string
  /** Full pipe request JSON plus LF, in UTF-8 bytes (default 65536). */
  maxRequestBytes?: number
  /** Full pipe response JSON plus LF, in UTF-8 bytes (default 262144). */
  maxResponseBytes?: number
  /** Maximum requests, including metadata and rejected calls, per shell command. */
  maxCalls?: number
  /** Deadline for one gateway request, including approval (default 60000). */
  requestTimeoutMs?: number
  /** Maximum command-scoped MCP authority lifetime (default 300000). */
  leaseTimeoutMs?: number
  /** Budget for relay launch and Provider initialization (default 30000). */
  startupTimeoutMs?: number
  /** Native pipe connection deadline (default 15000). */
  connectTimeoutMs?: number
  /** Managed process termination grace (default 1000). */
  graceMs?: number
}

/** Runtime configuration for explicit opt-in; default profiles do not mount it. */
export const Config: z<Config> = z.object({
  trustedReadOnlyTools: z.dict(z.array(String)).default({}),
  discoveryMode: z.union(['filesystem', 'legacy']).default('filesystem'),
  relayCommand: z.string().default('powershell.exe'),
  maxRequestBytes: z.natural().min(4096).max(16_777_216).default(65_536),
  maxResponseBytes: z.natural().min(4096).max(16_777_216).default(262_144),
  maxCalls: z.natural().min(1).max(10_000).default(100),
  requestTimeoutMs: z.natural().min(1).max(2_147_483_647).default(60_000),
  leaseTimeoutMs: z.natural().min(1).max(2_147_483_647).default(300_000),
  startupTimeoutMs: z.natural().min(1).max(2_147_483_647).default(30_000),
  connectTimeoutMs: z.natural().min(1).max(2_147_483_647).default(15_000),
  graceMs: z.natural().min(1).max(2_147_483_647).default(1000),
})

type ResolvedConfig = Required<Config>

interface ShellState {
  readonly owner: Agent
  readonly lifetime: AbortController
  readonly reset: PersistentPwshCommand['reset']
  relay?: McpPwshRelay
  active?: McpPwshGateway
  unavailable?: string
  closing?: Promise<void>
}

async function closeRelay(state: ShellState): Promise<void> {
  await state.relay?.close()
}

const INSTRUCTIONS = String.raw`## MCP discovery in PowerShell

Use Get-ChildItem mcp:\tools to list visible MCP servers. Find-McpTool -Server <name> -Query <literal text> returns a bounded page; continue with its NextCursor. Get-McpToolSchema -Server <name> -Name <raw tool name> reads the full JSON schema. The same schemas are readable through Get-Content in the mcp: drive; directory entries include the original names.

Load selected raw names with the server's existing load_tools tool. Starting with the next model step, Invoke-McpTool -Server <name> -Name <raw tool name> -ArgumentsJson '<JSON object>' calls an admitted tool and asks for approval. The mcp: drive is read-only. Discovery does not load or execute tools.

Get-ChildItem mcp:\resources lists resource servers. Find-McpResource -Server <name> lists a metadata page; add -Templates to list URI templates, or -Cursor to continue a page. Get-McpResource -Server <name> -Uri <uri> explicitly reads a resource and asks for approval. Resource directory entries contain metadata, not their contents. If PowerShell reports that this provider is unavailable, use the existing MCP search/load and resource tools.`

async function initializeProvider(ctx: Context, run: PersistentPwshCommand, state: ShellState, config: ResolvedConfig): Promise<void> {
  using startup = deadline(AbortSignal.any([run.signal, state.lifetime.signal]), config.startupTimeoutMs, 'MCP_PWSH_STARTUP_TIMEOUT')
  const nonce = randomUUID().replaceAll('-', '')
  const probe = `__DSH_MCP_PROBE_${nonce}__`
  const result = await run.initialize(`Write-Output ('${probe}' + $PID + ':' + $ExecutionContext.SessionState.LanguageMode)`, startup.signal)
  const match = new RegExp(`${probe}(\\d+):(FullLanguage|ConstrainedLanguage|RestrictedLanguage|NoLanguage)(?:\\r?\\n|$)`).exec(result)
  if (match === null || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) {
    throw new McpPwshUnavailableError('PowerShell did not provide its process identity and language mode')
  }
  if (match[2] !== 'FullLanguage') throw new McpPwshUnavailableError('This PowerShell language mode does not permit the MCP provider')
  startup.signal.throwIfAborted()
  const executable = await ctx.subprocess.resolveExecutable(config.relayCommand, undefined, startup.signal)
  const relay = await startRelay(ctx, {
    executable, cwd: process.cwd(), clientPid: Number(match[1]),
    maxRequestBytes: config.maxRequestBytes, maxResponseBytes: config.maxResponseBytes,
    connectTimeoutMs: config.connectTimeoutMs, requestTimeoutMs: config.requestTimeoutMs,
    graceMs: config.graceMs, signal: startup.signal,
    request: (request) => {
      const active = state.active
      if (active === undefined) throw new McpPwshTransportError('MCP requests require an active PowerShell tool call')
      return active.request(request)
    },
  })
  state.relay = relay
  const relayFailed = (): void => { state.lifetime.abort(relay.signal.reason) }
  relay.signal.addEventListener('abort', relayFailed, { once: true })
  const source = providerScript({
    pipeName: relay.pipeName, relayPid: relay.relayPid,
    maxRequestBytes: config.maxRequestBytes, maxResponseBytes: config.maxResponseBytes,
    connectTimeoutMs: config.connectTimeoutMs, requestTimeoutMs: config.requestTimeoutMs,
  })
  const encoded = Buffer.from(source, 'utf8').toString('base64')
  const variable = `__dsh_mcp_source_${nonce}`
  // Each console input line stays small even with a complete in-memory provider.
  await run.initialize(`$global:${variable} = ''`, startup.signal)
  for (let offset = 0; offset < encoded.length; offset += 2048) {
    startup.signal.throwIfAborted()
    await run.initialize(`$global:${variable} += '${encoded.slice(offset, offset + 2048)}'`, startup.signal)
  }
  const success = `__DSH_MCP_READY_${nonce}__`
  const installed = await run.initialize(`try { . ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($global:${variable})))); Write-Output '${success}' } finally { Remove-Variable -Name '${variable}' -Scope Global -ErrorAction SilentlyContinue }`, startup.signal)
  startup.signal.throwIfAborted()
  relay.signal.throwIfAborted()
  if (!installed.split(/\r?\n/).includes(success)) throw new McpPwshUnavailableError('PowerShell could not initialize the MCP provider')
}

/**
 * Attach discovery to persistent PowerShell without changing its sandbox mode.
 * @param ctx - plugin scope for tools, subprocess ownership, and optional prompt.
 * @param input - deployment configuration, resolved once at activation.
 */
export function apply(ctx: Context, input: Config): void {
  const config: ResolvedConfig = {
    trustedReadOnlyTools: input.trustedReadOnlyTools ?? {},
    discoveryMode: input.discoveryMode ?? 'filesystem', relayCommand: input.relayCommand ?? 'powershell.exe',
    maxRequestBytes: input.maxRequestBytes ?? 65_536, maxResponseBytes: input.maxResponseBytes ?? 262_144,
    maxCalls: input.maxCalls ?? 100, requestTimeoutMs: input.requestTimeoutMs ?? 60_000, leaseTimeoutMs: input.leaseTimeoutMs ?? 300_000,
    startupTimeoutMs: input.startupTimeoutMs ?? 30_000, connectTimeoutMs: input.connectTimeoutMs ?? 15_000,
    graceMs: input.graceMs ?? 1000,
  }
  if (config.relayCommand.trim().length === 0) throw new McpPwshUnavailableError('relayCommand must name a trusted Windows PowerShell executable')
  if (config.discoveryMode === 'legacy') return
  ctx.plugin(McpToolDirectory, { maxSchemaBytes: config.maxResponseBytes - 256 })
  ctx.inject(['mcpToolDirectory'], (inner) => {
    const states = new Map<TerminalSessionId, ShellState>()
    const ownerCleanups = new Map<Agent, () => void | Promise<void>>()
    const lifecycle = new AbortController()

    const close = (id: TerminalSessionId, state: ShellState): Promise<void> => {
      state.closing ??= (async () => {
        state.lifetime.abort(new McpPwshTransportError('PowerShell MCP session closed'))
        await state.active?.close(state.lifetime.signal.reason)
        await state.relay?.close()
        states.delete(id)
      })()
      return state.closing
    }

    inner.effect(() => async () => {
      lifecycle.abort(new McpPwshTransportError('PowerShell MCP adapter unloaded'))
      const results = await Promise.allSettled([...states].map(async ([id, state]) => {
        await close(id, state)
        await state.reset('PowerShell MCP adapter unloaded')
      }))
      const cleanups = [...ownerCleanups.values()]
      ownerCleanups.clear()
      await Promise.all(cleanups.map(async (cleanup) => { await cleanup() }))
      const failures: unknown[] = []
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
      if (failures.length > 0) throw new AggregateError(failures, 'PowerShell MCP adapter cleanup failed')
    }, 'mcp-pwsh sessions')

    inner.on('pwsh-persistent/session-close', async (owner, id) => {
      const state = states.get(id)
      if (state?.owner === owner) await close(id, state)
    })

    inner.on('pwsh-persistent/command', async (run, next) => {
      lifecycle.signal.throwIfAborted()
      let state = states.get(run.sessionId)
      if (state === undefined) {
        if (!run.fresh) {
          await run.reset('PowerShell restarted for MCP provider initialization')
          return 'PowerShell was restarted to enable MCP discovery. Retry the command in the new session.'
        }
        state = { owner: run.owner, reset: reason => run.reset(reason), lifetime: new AbortController() }
        states.set(run.sessionId, state)
        if (!ownerCleanups.has(run.owner)) {
          const owner = run.owner
          const cleanup = owner.ctx.effect(() => async () => {
            ownerCleanups.delete(owner)
            await Promise.all([...states].filter(([_id, value]) => value.owner === owner).map(([id, value]) => close(id, value)))
          }, 'mcp-pwsh owner cleanup')
          ownerCleanups.set(owner, cleanup)
        }
      }
      if (state.unavailable !== undefined) return next()
      if (state.lifetime.signal.aborted) {
        await run.reset('PowerShell MCP relay was lost')
        throw new McpPwshTransportError('The MCP connection was lost and PowerShell was reset. Check tool results before retrying a write')
      }
      const gateway = createMcpPwshGateway(inner, run.exec, {
        trustedReadOnlyTools: config.trustedReadOnlyTools,
        signal: AbortSignal.any([run.signal, state.lifetime.signal, lifecycle.signal]),
        maxRequestBytes: config.maxRequestBytes, maxResponseBytes: config.maxResponseBytes,
        maxCalls: config.maxCalls, timeoutMs: config.leaseTimeoutMs,
      })
      state.active = gateway
      try {
        if (state.relay === undefined) {
          try {
            await initializeProvider(inner, run, state, config)
          } catch (error: unknown) {
            run.signal.throwIfAborted()
            lifecycle.signal.throwIfAborted()
            await closeRelay(state)
            state.unavailable = 'MCP filesystem discovery is unavailable in this PowerShell environment. Use the existing MCP search/load tools.'
            inner.logger.warn('PowerShell MCP provider initialization failed', error)
            if (states.get(run.sessionId) !== state) return `${state.unavailable}\nPowerShell was reset during initialization. Retry the command.`
            return `${state.unavailable}\n${await next()}`
          }
        }
        return await next()
      } finally {
        delete state.active
        await gateway.close()
      }
    })

    inner.inject(['systemPrompt'], (prompt) => {
      prompt.systemPrompt.section({
        name: 'mcp-pwsh-discovery', order: prompt.systemPrompt.getSectionOrder('MCP_SERVERS'),
        interpolate: false, text: ({ scope }) => inner.tools.get('pwsh', scope) === undefined ? ''
          : Object.keys(config.trustedReadOnlyTools).length === 0 ? INSTRUCTIONS
            : INSTRUCTIONS.replace('calls an admitted tool and asks for approval.', 'calls an admitted tool through host policy. Host-reviewed read-only tools can run without an additional bridge approval; all other calls ask for approval.'),
        retirement: 'The instructions for MCP discovery in PowerShell no longer apply.',
      })
    })
  })
}
