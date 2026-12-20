/** Only ODR's Windows process boundary is replaced; MCP connections remain real. */
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'

export default class RegistryFixture extends SubprocessRuntime {
  override resolveExecutable(command: string) { return Promise.resolve(command) }
  override terminalEnvironment() { return Promise.resolve({ platform: 'windows' as const }) }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (spec.argv.join(' ') !== 'odr.exe mcp list') throw new Error('Unexpected registry fixture command')
    const server = process.env.DSH_ODR_FIXTURE_SERVER
    if (server === undefined) throw new Error('The ODR fixture server is not configured')
    const text = JSON.stringify([{ manifest: { name: 'Registry fixture', server: { mcp_config: { command: process.execPath, args: [server] } } } }])
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
      done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: () => Promise.resolve(true),
    }
  }
  override spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> { throw new Error('No terminal in the ODR fixture') }
}
