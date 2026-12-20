/** Execute the real read-only provider; no Windows desktop API is required. */
import { spawnSync } from 'node:child_process'
import { win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { desktopDriveInstallScript, desktopDriveUpdateScript } from '../src/desktop-drive-script.ts'

const executable = process.platform === 'win32'
  ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'pwsh'
const probe = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8', timeout: 10_000 })
const absent = process.platform !== 'win32' && probe.error !== undefined && 'code' in probe.error && probe.error.code === 'ENOENT'
if (!absent && probe.status !== 0) throw new Error('PowerShell desktop drive tests cannot start', { cause: probe.error })

const snapshot = { snapshotId: 'snapshot-1', windowHandle: '42', nodes: [{ name: "保存 '$() 🐟", patterns: ['invoke'] }] }
function run(script: string): unknown {
  const bootstrap = "$ProgressPreference = 'SilentlyContinue'; [Console]::InputEncoding = New-Object Text.UTF8Encoding($false); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))"
  const program = "$ErrorActionPreference = 'Stop';\n" + desktopDriveInstallScript() + '\n' + script
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64')], {
    input: Buffer.from(program, 'utf8').toString('base64'), encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)
}

describe.skipIf(absent)('read-only desktop PowerShell provider', () => {
  it('lists a bounded snapshot and preserves unicode without interpreting source text', () => {
    const output = run('& { ' + desktopDriveUpdateScript(JSON.stringify(snapshot), '42', 30_000) + ' }' + String.raw`
$tree = Get-Content desktop:\windows\42\tree.json -Raw | ConvertFrom-Json
$entries = @(Get-ChildItem desktop:\ -Recurse | ForEach-Object { $_.Name })
@{ names = $entries; tree = $tree } | ConvertTo-Json -Depth 10 -Compress
`)
    expect(output).toEqual({ names: ['windows', '42', 'tree.json'], tree: snapshot })
  })
  it('denies writes and keeps each mounted drive observation separate', () => {
    const output = run('& { ' + desktopDriveUpdateScript(JSON.stringify(snapshot), '42', 30_000) + ' }' + String.raw`
$denied = $false
try { Set-Content desktop:\windows\42\tree.json '{}' -ErrorAction Stop } catch { $denied = $true }
New-PSDrive -Name peer -PSProvider DshDesktopTree -Root ([IO.Path]::DirectorySeparatorChar.ToString()) | Out-Null
@{ denied = $denied; peerCount = @(Get-ChildItem peer:\windows).Count; original = (Get-Content desktop:\windows\42\tree.json -Raw | ConvertFrom-Json).snapshotId } | ConvertTo-Json -Compress
`)
    expect(output).toEqual({ denied: true, peerCount: 0, original: 'snapshot-1' })
  })
  it('clears observations and rejects traversal outside the drive', () => {
    const output = run('& { ' + desktopDriveUpdateScript(JSON.stringify(snapshot), '42', 30_000) + ' }' + '\n'
      + desktopDriveUpdateScript(undefined, undefined, 0) + String.raw`
@{ count = @(Get-ChildItem desktop:\windows).Count; present = [bool](Test-Path desktop:\windows\42\tree.json) } | ConvertTo-Json -Compress
`)
    expect(output).toEqual({ count: 0, present: false })
    expect(() => desktopDriveUpdateScript('{}', "42'; throw 'bad'", 1)).toThrow()
    expect(() => desktopDriveUpdateScript('{}', '42', 1.5)).toThrow()
  })
})
