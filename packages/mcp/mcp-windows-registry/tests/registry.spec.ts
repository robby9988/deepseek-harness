/** Registry output is untrusted process JSON; startup never consumes partial listings. */
import { Context } from '@deepseek-ai/cordis'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalSpawnSpec, SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { McpWindowsRegistry, parseWindowsRegistry } from '../src/registry.ts'

const manifest = (name = 'Files', command = 'odr.exe', args: string[] = ['mcp', 'run', 'Files']) => ({ manifest: { name, server: { mcp_config: { command, args } } } })

describe('Windows registry JSON adapter', () => {
  it('decodes unique resolved launches and preserves arguments literally', () => {
    expect(parseWindowsRegistry(JSON.stringify([manifest('文件', 'C:\\Program Files\\Files.exe', ['a b', '$(never execute)'])]), 4)).toEqual([
      { registryName: '文件', command: 'C:\\Program Files\\Files.exe', args: ['a b', '$(never execute)'] },
    ])
    expect(parseWindowsRegistry(JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: { command: 'A.exe' } } } }]), 4)[0]?.args).toEqual([])
  })
  it.each([
    'not json', '{}', '[null]', JSON.stringify([manifest(), manifest()]),
    JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: { command: '${__dirname}/server.exe' } } } }]),
    JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: { command: 'a.exe', env: { TOKEN: 'private' } } } } }]),
    JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: { command: 'a.exe', args: [1] } } } }]),
    JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: { command: 'a.exe', platform_overrides: {} } } } }]),
    JSON.stringify([{ manifest: { name: 'A', server: {} } }]),
    JSON.stringify([{ manifest: { name: 'A', server: { mcp_config: null } } }]),
  ])('refuses unsupported or ambiguous listings without echoing their contents: %s', (source) => {
    expect(() => parseWindowsRegistry(source, 4)).toThrow(expect.objectContaining({ code: 'MCP_WINDOWS_REGISTRY_PROTOCOL' }))
  })
  it('bounds the complete server list', () => {
    expect(() => parseWindowsRegistry(JSON.stringify([manifest('A'), manifest('B')]), 1)).toThrow()
  })
})

class RegistryProcess extends SubprocessRuntime {
  spec: SubprocessSpawnSpec | undefined
  platform: 'windows' | 'posix' = 'windows'
  text = JSON.stringify([manifest()])
  lossy = false
  exitCode = 0
  empty = true
  waits = 0
  terminate = vi.fn()
  waitForExit: () => Promise<boolean> = () => { this.waits++; return Promise.resolve(this.empty) }
  override resolveExecutable(command: string) { return Promise.resolve(command) }
  override terminalEnvironment() { return Promise.resolve({ platform: this.platform }) }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spec = spec
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: { readFrom: () => ({ text: this.text, nextOffset: this.text.length, lossy: this.lossy }) } },
      done: Promise.resolve({ exitCode: this.exitCode, signal: null }), terminate: this.terminate,
      waitForExit: () => this.waitForExit(),
    }
  }
  override spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> { throw new Error('No terminal in this fixture') }
}

const options = { command: 'odr.exe', cwd: 'C:\\Windows', dialect: 'mcp' as const, timeoutMs: 1000, shutdownTimeoutMs: 1000, graceMs: 10, maxBytes: 4096, maxServers: 4 }
describe('Windows registry process lifetime', () => {
  it('uses the documented argv, bounded collection and confirmed cleanup', async () => {
    const subprocess = new RegistryProcess(new Context())
    expect(await new McpWindowsRegistry(subprocess, options).discover(new AbortController().signal)).toHaveLength(1)
    expect(subprocess.spec).toMatchObject({ argv: ['odr.exe', 'mcp', 'list'], stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 } } })
    expect(subprocess.terminate).toHaveBeenCalledOnce()
    await new McpWindowsRegistry(subprocess, { ...options, dialect: 'legacy' }).discover(new AbortController().signal)
    expect(subprocess.spec?.argv).toEqual(['odr.exe', 'list'])
  })
  it('never spawns ODR on a non-Windows execution world', async () => {
    const subprocess = new RegistryProcess(new Context())
    subprocess.platform = 'posix'
    await expect(new McpWindowsRegistry(subprocess, options).discover(new AbortController().signal)).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_UNAVAILABLE' })
    expect(subprocess.spec).toBeUndefined()
  })
  it('rejects truncated output, failed exit and unconfirmed cleanup', async () => {
    const subprocess = new RegistryProcess(new Context())
    const registry = new McpWindowsRegistry(subprocess, options)
    subprocess.lossy = true
    await expect(registry.discover(new AbortController().signal)).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_PROTOCOL' })
    subprocess.lossy = false
    subprocess.exitCode = 1
    await expect(registry.discover(new AbortController().signal)).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_UNAVAILABLE' })
    subprocess.empty = false
    await expect(registry.discover(new AbortController().signal)).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_CLEANUP' })
  })
  it('still joins the owned range when sending termination fails', async () => {
    const subprocess = new RegistryProcess(new Context())
    subprocess.terminate.mockImplementation(() => { throw new Error('signal failed') })
    const pending = new McpWindowsRegistry(subprocess, options).discover(new AbortController().signal)
    await expect(pending).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_CLEANUP' })
    await expect(pending).rejects.toHaveProperty('cause', expect.any(AggregateError))
    expect(subprocess.waits).toBe(1)
  })
  it('reports an unconfirmed range check as a cleanup failure', async () => {
    const subprocess = new RegistryProcess(new Context())
    subprocess.waitForExit = () => Promise.reject(new Error('range inspection failed'))
    await expect(new McpWindowsRegistry(subprocess, options).discover(new AbortController().signal)).rejects.toMatchObject({
      code: 'MCP_WINDOWS_REGISTRY_CLEANUP',
      cause: expect.any(AggregateError),
    })
  })
})
