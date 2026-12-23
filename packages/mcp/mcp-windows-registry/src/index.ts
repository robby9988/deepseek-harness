/** Opt-in pinned Windows registry entries mounted through the ordinary MCP manager. @module */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { McpWindowsRegistry, McpWindowsRegistryError } from './registry.ts'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-subprocess'

/** Cordis registration name. */
export const name = 'mcp-windows-registry'
/** Discovery uses the local execution world and normal server lifecycle owner. */
export const inject = ['subprocess', 'mcpManager']

interface SelectedServer {
  /** Exact name recorded in the ODR manifest. */
  registryName: string
  /** Unique local MCP namespace, limited to 32 ASCII letters, digits, underscores or hyphens. */
  serverName: string
  /** Reviewed executable string that the registry must match exactly. */
  command: string
  /** Reviewed argument array, including its exact order and spelling. */
  args: string[]
}

/** Explicit host opt-in and reviewed stdio launches; discovery never enables arbitrary registry entries. */
export interface Config {
  /** Trusted ODR executable; defaults to odr.exe. */
  command: string
  /** Explicit working directory for listing and selected managed servers. */
  cwd: string
  /** Documented command family: mcp invokes odr mcp list; legacy invokes odr list. */
  dialect: 'mcp' | 'legacy'
  /** Listing deadline in milliseconds, including executable resolution; defaults to 10000. */
  timeoutMs: number
  /** Budget to confirm the listing process range exited; defaults to 5000 milliseconds. */
  shutdownTimeoutMs: number
  /** Managed process termination grace; defaults to 1000 milliseconds. */
  graceMs: number
  /** Maximum complete UTF-8 listing bytes; defaults to 262144. */
  maxBytes: number
  /** Maximum accepted registry manifests; defaults to 256. */
  maxServers: number
  /** One reviewed registry entry. Omission or null keeps this row inactive. Use one Loader row per server. */
  server?: SelectedServer | null
  /** Managed server tool exposure; bounded search is the default. */
  toolLoading: 'search' | 'on-demand' | 'eager'
}

type ConfigInput = Pick<Config, 'cwd'> & Partial<Omit<Config, 'cwd'>>

/** Defaults select bounded search discovery; every launch and working directory is explicit. */
export const Config = z.object({
  command: z.string().default('odr.exe'),
  cwd: z.string().required(),
  dialect: z.union(['mcp', 'legacy']).default('mcp'),
  timeoutMs: z.natural().min(1).max(300_000).default(10_000),
  shutdownTimeoutMs: z.natural().min(1).max(30_000).default(5_000),
  graceMs: z.natural().min(1).max(30_000).default(1_000),
  maxBytes: z.natural().min(1024).max(16_777_216).default(262_144),
  maxServers: z.natural().min(1).max(10_000).default(256),
  server: (z.object({
    registryName: z.string().required(),
    serverName: z.string().pattern(/^[A-Za-z0-9_-]{1,32}$/).required(),
    command: z.string().required(),
    args: z.array(String).required(),
  }) as z<SelectedServer | null | undefined>).default(undefined),
  toolLoading: z.union(['search', 'on-demand', 'eager']).default('search'),
}) as z<ConfigInput, Config>

/**
 * Verify one selected registry launch, then register it under this Loader row's lifetime.
 * @param ctx - owning Cordis scope and configured process/manager services.
 * @param config - resolved registry budgets and explicitly pinned server commands.
 * @returns after listing and registration; MCP connection status remains owned by mcpManager.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const selection = config.server
  if (selection == null) return
  for (const value of [config.command, config.cwd, selection.registryName, selection.command]) {
    if (value.trim().length === 0 || value.includes('\0')) throw new McpWindowsRegistryError('Registry command, working directory and selections must be nonempty.', 'MCP_WINDOWS_REGISTRY_PROTOCOL')
  }
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() })
  const fiber = ctx.fiber
  ctx.on('internal/plugin', (changed) => { if (changed === fiber && changed.uid === null) lifetime.abort() }, { global: true })
  const records = await new McpWindowsRegistry(ctx.subprocess, config).discover(lifetime.signal)
  lifetime.signal.throwIfAborted()
  const record = records.find(entry => entry.registryName === selection.registryName)
  if (record === undefined || record.command !== selection.command
    || record.args.length !== selection.args.length || record.args.some((value, index) => value !== selection.args[index])) {
    throw new McpWindowsRegistryError(`Registry entry ${JSON.stringify(selection.registryName)} is absent or its launch changed. Review the selection before enabling it.`, 'MCP_WINDOWS_REGISTRY_PROTOCOL')
  }
  if (ctx.mcpManager.list().some(server => server.name === selection.serverName)) {
    throw new McpWindowsRegistryError('The selected MCP namespace is already registered.', 'MCP_WINDOWS_REGISTRY_PROTOCOL')
  }
  ctx.effect(() => ctx.mcpManager.register(selection.serverName, {
    transport: 'stdio', command: record.command, args: record.args, cwd: config.cwd,
    toolLoading: config.toolLoading,
  }), `Windows registry ${selection.serverName}`)
}
