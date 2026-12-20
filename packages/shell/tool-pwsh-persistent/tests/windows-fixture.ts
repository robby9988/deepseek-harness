import SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

export const sudoCapability = {
  path: 'C:\\Windows\\System32\\sudo.exe',
  pwsh: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  exists: true,
  mode: 3,
  policy: null,
}

/** Fake process transport only; tests compose the real tools, policy and approval services. */
export class WindowsProbeFixture extends SubprocessRuntime {
  requests: SubprocessSpawnSpec[] = []
  output = JSON.stringify(sudoCapability)
  errorOutput = ''
  exitCode = 0
  lossy = false

  resolveExecutable(): Promise<string> { return Promise.resolve(sudoCapability.pwsh) }
  terminalEnvironment() { return Promise.resolve({ platform: 'windows' as const }) }
  spawnTerminal(): never { throw new Error('unexpected native terminal allocation') }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    spec.signal?.throwIfAborted()
    this.requests.push(spec)
    const stdout = this.output
    const stderr = this.errorOutput
    const lossy = this.lossy
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: {
        stdout: { readFrom: () => ({ text: stdout, nextOffset: Buffer.byteLength(stdout), lossy }) },
        stderr: { readFrom: () => ({ text: stderr, nextOffset: Buffer.byteLength(stderr), lossy: false }) },
      },
      done: Promise.resolve({ exitCode: this.exitCode, signal: null }),
      terminate: () => {},
      waitForExit: () => Promise.resolve(true),
    }
  }
}
