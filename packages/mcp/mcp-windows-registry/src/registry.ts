/** Bounded adapter for the Windows On-device Agent Registry's documented JSON listing. @module */
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { deadline } from '@deepseek-ai/dsh-timeout'

/** Explicit limits and CLI dialect; no undocumented output flag or registry key is assumed. */
export interface McpWindowsRegistryOptions {
  command: string
  cwd: string
  dialect: 'mcp' | 'legacy'
  timeoutMs: number
  shutdownTimeoutMs: number
  graceMs: number
  maxBytes: number
  maxServers: number
}

/** Resolved stdio launch from a registry manifest; credentials and unresolved templates are not accepted. */
export interface McpWindowsRegistryEntry {
  registryName: string
  command: string
  args: string[]
}

/** Registry discovery failures never start a listed MCP server. */
export class McpWindowsRegistryError extends HarnessError {
  constructor(
    message: string,
    override readonly code: 'MCP_WINDOWS_REGISTRY_UNAVAILABLE' | 'MCP_WINDOWS_REGISTRY_PROTOCOL' | 'MCP_WINDOWS_REGISTRY_CLEANUP',
    options?: ErrorOptions,
  ) {
    super(message, code, options)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

function argumentsList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && !item.includes('\0'))
}

function invalid(): never {
  throw new McpWindowsRegistryError('Windows registry returned an unsupported or ambiguous MCP listing. Review the installed ODR version and selected CLI dialect.', 'MCP_WINDOWS_REGISTRY_PROTOCOL')
}

/**
 * Decode only the documented manifest.server.mcp_config stdio representation.
 * @param source - complete bounded JSON text, never a lossy subprocess tail.
 * @param maxServers - maximum number of registered manifests accepted.
 * @returns unique named launches; environment expansion and platform overrides are refused.
 */
export function parseWindowsRegistry(source: string, maxServers: number): McpWindowsRegistryEntry[] {
  let decoded: unknown
  try { decoded = JSON.parse(source) } catch (cause: unknown) {
    throw new McpWindowsRegistryError('Windows registry did not return JSON. Review the installed ODR version and selected CLI dialect.', 'MCP_WINDOWS_REGISTRY_PROTOCOL', { cause })
  }
  if (!Array.isArray(decoded) || decoded.length > maxServers) invalid()
  const result: McpWindowsRegistryEntry[] = []
  const names = new Set<string>()
  for (const item of decoded) {
    if (!object(item) || !object(item.manifest) || !text(item.manifest.name) || names.has(item.manifest.name)) invalid()
    const registryName = item.manifest.name
    const manifest = item.manifest
    if (!object(manifest.server) || !object(manifest.server.mcp_config)) invalid()
    const config = manifest.server.mcp_config
    const args = config.args ?? []
    if (!text(config.command) || !argumentsList(args)
      || (config.env !== undefined && (!object(config.env) || Object.keys(config.env).length > 0))
      || config.platform_overrides !== undefined
      || [config.command, ...args].some(value => value.includes('${'))) invalid()
    names.add(registryName)
    result.push({ registryName, command: config.command, args })
  }
  return result
}

/** Host-owned read-only discovery; a caller separately decides which returned launches it trusts. */
export class McpWindowsRegistry {
  constructor(private readonly subprocess: SubprocessRuntime, private readonly options: McpWindowsRegistryOptions) { }

  /**
   * Run ODR once with bounded output, cancellation and confirmed process cleanup.
   * @param signal - caller or plugin lifetime; aborting cancels listing, never a selected server.
   * @returns resolved registry records after the listing process range is empty.
   */
  async discover(signal: AbortSignal): Promise<McpWindowsRegistryEntry[]> {
    const config = this.options
    using budget = deadline(signal, config.timeoutMs, 'MCP_WINDOWS_REGISTRY_TIMEOUT')
    const environment = await this.subprocess.terminalEnvironment(budget.signal)
    if (environment.platform !== 'windows') {
      throw new McpWindowsRegistryError('The Windows agent registry is unavailable in this execution environment.', 'MCP_WINDOWS_REGISTRY_UNAVAILABLE')
    }
    const executable = await this.subprocess.resolveExecutable(config.command, undefined, budget.signal)
    const child = this.subprocess.spawn({
      argv: [executable, ...config.dialect === 'mcp' ? ['mcp', 'list'] : ['list']],
      cwd: config.cwd,
      stdio: { stdin: 'ignore', stdout: { maxBytes: config.maxBytes }, stderr: { maxBytes: 4096 } },
      signal: budget.signal,
      graceMs: config.graceMs,
    })
    try {
      const outcome = await child.done
      budget.signal.throwIfAborted()
      if (outcome.exitCode !== 0) throw new McpWindowsRegistryError('ODR listing failed. Check Windows support, package identity and registry permissions.', 'MCP_WINDOWS_REGISTRY_UNAVAILABLE')
      const output = child.collected.stdout?.readFrom(0)
      if (output === undefined || output.lossy || Buffer.byteLength(output.text, 'utf8') > config.maxBytes) {
        throw new McpWindowsRegistryError('ODR listing exceeded the configured output budget; no servers were registered.', 'MCP_WINDOWS_REGISTRY_PROTOCOL')
      }
      return parseWindowsRegistry(output.text, config.maxServers)
    } finally {
      const failures: unknown[] = []
      try { child.terminate() } catch (cause) { failures.push(cause) }
      using cleanup = deadline(undefined, config.shutdownTimeoutMs, 'MCP_WINDOWS_REGISTRY_CLEANUP_TIMEOUT')
      try {
        if (!await child.waitForExit(cleanup.signal)) failures.push(new Error('The ODR listing process range is not empty'))
      } catch (cause) { failures.push(cause) }
      if (failures.length > 0) {
        throw new McpWindowsRegistryError('The ODR listing process did not cleanly exit; registration stopped.', 'MCP_WINDOWS_REGISTRY_CLEANUP', {
          cause: new AggregateError(failures, 'ODR cleanup failed'),
        })
      }
    }
  }
}
