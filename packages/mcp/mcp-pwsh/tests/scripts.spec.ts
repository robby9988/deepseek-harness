import { execFile, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { commonSource } from '../src/scripts/common.ts'
import { providerCommands, providerScript, providerSource } from '../src/scripts/provider.ts'
import { relayScript, relaySource } from '../src/scripts/relay.ts'

const windows = process.platform === 'win32'
const executable = windows
  ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'pwsh'
const probe = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
  encoding: 'utf8', timeout: 10_000, windowsHide: true,
})
const available = probe.status === 0
const fixture = fileURLToPath(new URL('./fixtures/provider-probe.ps1', import.meta.url))

describe.skipIf(!windows && !available)('PowerShell MCP provider scripts', () => {
  it('executes provider navigation, read-only enforcement, lossless JSON and bounded IPC with a mock stream', async () => {
    expect(available, `PowerShell probe failed: ${probe.error?.message ?? probe.stderr}`).toBe(true)
    if (windows) expect(probe.stdout.trim()).toMatch(/^5\.1\./)
    const payload = JSON.stringify({
      commonSource, providerSource, providerCommands, relaySource, relayScript,
      providerScript: providerScript({
        pipeName: 'dsh-mcp-0123456789abcdef0123456789abcdef', relayPid: 123,
        maxRequestBytes: 8192, maxResponseBytes: 16384, connectTimeoutMs: 1000, requestTimeoutMs: 1000,
      }),
    })
    const output = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', fixture], {
        encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error !== null) reject(new Error(`PowerShell script checks failed: ${error.message}\n${stdout}\n${stderr}`, { cause: error }))
        else resolve({ stdout, stderr })
      })
      child.stdin?.end(payload)
    })
    expect(output.stderr).toBe('')
    expect(output.stdout).toContain('PASS mcp-pwsh scripts: 21 cases')
  }, 70_000)
})
