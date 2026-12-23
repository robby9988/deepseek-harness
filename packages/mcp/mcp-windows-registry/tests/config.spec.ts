/** Config validation and activation gates for the Windows registry adapter. */
import { Context } from '@deepseek-ai/cordis'
import type { McpManagedServerView, McpServerRegistration } from '@deepseek-ai/dsh-mcp-manager'
import SubprocessRuntime, {
  type SubprocessHandle, type SubprocessOutcome, type SubprocessSpawnSpec,
  type SubprocessTerminalHandle, type SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as Registry from '../src/index.ts'

const selection = { registryName: 'Files', serverName: 'files', command: 'C:\\Files.exe', args: ['--stdio'] }
const manifest = (registryName = selection.registryName, command = selection.command, args: string[] = selection.args) =>
  ({ manifest: { name: registryName, server: { mcp_config: { command, args } } } })

class RegistrySubprocess extends SubprocessRuntime {
  platform: 'windows' | 'posix' = 'windows'
  text = JSON.stringify([manifest()])
  outcome: Promise<SubprocessOutcome> = Promise.resolve({ exitCode: 0, signal: null })
  onRead: (() => void) | undefined
  spawns = 0
  terminate = vi.fn()
  waitForExit = vi.fn(() => Promise.resolve(true))
  override resolveExecutable(command: string) { return Promise.resolve(command) }
  override terminalEnvironment() { return Promise.resolve({ platform: this.platform }) }
  override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns++
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: {
        stdout: {
          readFrom: () => {
            this.onRead?.()
            return { text: this.text, nextOffset: this.text.length, lossy: false }
          },
        },
      },
      done: this.outcome, terminate: this.terminate, waitForExit: this.waitForExit,
    }
  }
  override spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> { throw new Error('No terminal in this fixture') }
}

function fakeManager(servers: McpManagedServerView[] = []) {
  const register = vi.fn((_name: string, _entry: McpServerRegistration) => () => {})
  return { servers, list: () => servers, register }
}

function setup() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const subprocess = new RegistrySubprocess(ctx)
  const manager = fakeManager()
  ctx.provide('mcpManager', manager)
  return { ctx, subprocess, manager }
}

describe('Windows registry config', () => {
  it('keeps an omitted or undefined server inactive', () => {
    expect(Registry.Config({ cwd: 'C:\\Windows' }).server).toBeUndefined()
    expect(Registry.Config({ cwd: 'C:\\Windows', server: undefined } as never).server).toBeUndefined()
  })
  it('accepts a complete reviewed server selection and rejects a partial one', () => {
    expect(Registry.Config({ cwd: 'C:\\Windows', server: selection }).server).toEqual(selection)
    expect(() => Registry.Config({ cwd: 'C:\\Windows', server: {} as never })).toThrow('$.server.registryName missing required value')
  })
})

describe('Windows registry plugin activation', () => {
  it.each([{}, { server: null }])('returns without discovery for an inactive selection %j', async (input) => {
    const { ctx, subprocess, manager } = setup()
    await expect(Registry.apply(ctx, Registry.Config({ cwd: 'C:\\Windows', ...input }))).resolves.toBeUndefined()
    expect(subprocess.spawns).toBe(0)
    expect(manager.register).not.toHaveBeenCalled()
  })
  it('rejects blank and NUL command fields before discovery', async () => {
    const { ctx, subprocess } = setup()
    await expect(Registry.apply(ctx, Registry.Config({ cwd: '   ', server: selection }))).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_PROTOCOL' })
    await expect(Registry.apply(ctx, Registry.Config({ cwd: 'C:\\Windows', server: { ...selection, command: 'bad\0' } }))).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_PROTOCOL' })
    expect(subprocess.spawns).toBe(0)
  })
  it('registers the reviewed launch under the plugin lifetime and aborts it on unload', async () => {
    const { ctx, subprocess, manager } = setup()
    manager.servers.push({ name: 'other', configured: false, status: { state: 'disabled' } })
    const fiber = await ctx.plugin(Registry, Registry.Config({ cwd: 'C:\\Windows', server: selection }))
    expect(subprocess.spawns).toBe(1)
    expect(manager.register).toHaveBeenCalledWith('files', {
      transport: 'stdio', command: selection.command, args: selection.args, cwd: 'C:\\Windows', toolLoading: 'search',
    })
    ctx.emit('internal/plugin', ctx.fiber)
    ctx.emit('internal/plugin', fiber)
    await fiber.dispose()
  })
  const mismatches = [
    { label: 'an absent registry name', record: manifest('Other') },
    { label: 'a changed command', record: manifest(selection.registryName, 'C:\\Other.exe') },
    { label: 'a changed argument count', record: manifest(selection.registryName, selection.command, ['--stdio', '--extra']) },
    { label: 'a changed argument value', record: manifest(selection.registryName, selection.command, ['--other']) },
  ]
  it.each(mismatches)('rejects $label before registration', async ({ record }) => {
    const { ctx, subprocess, manager } = setup()
    subprocess.text = JSON.stringify([record])
    await expect(Registry.apply(ctx, Registry.Config({ cwd: 'C:\\Windows', server: selection }))).rejects.toMatchObject({ code: 'MCP_WINDOWS_REGISTRY_PROTOCOL' })
    expect(manager.register).not.toHaveBeenCalled()
  })
  it('rejects an already registered MCP namespace', async () => {
    const { ctx, manager } = setup()
    manager.servers.push({ name: selection.serverName, configured: false, status: { state: 'disabled' } })
    await expect(Registry.apply(ctx, Registry.Config({ cwd: 'C:\\Windows', server: selection }))).rejects.toThrow('already registered')
    expect(manager.register).not.toHaveBeenCalled()
  })
  it('stops before registration when the plugin unloads during discovery output', async () => {
    const { ctx, subprocess, manager } = setup()
    let disposing: Promise<void> | undefined
    const fiber = ctx.plugin(Registry, Registry.Config({ cwd: 'C:\\Windows', server: selection }))
    subprocess.onRead = () => { disposing = fiber.dispose() }
    await vi.waitFor(() => { expect(subprocess.terminate).toHaveBeenCalled() })
    await disposing
    expect(manager.register).not.toHaveBeenCalled()
  })
})
