/** Exercise the shipped package identity and uninstall ownership gates in real PowerShell. */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseWindowsIdentityConfig, renderWindowsIdentityManifest } from '../windows-identity/build.mjs'

const executable = process.platform === 'win32'
  ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'pwsh'
const probe = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8', timeout: 10_000 })
const absent = process.platform !== 'win32' && probe.error !== undefined && 'code' in probe.error && probe.error.code === 'ENOENT'
if (!absent && probe.status !== 0) throw new Error('Cannot start identity policy PowerShell tests', { cause: probe.error })

const config = { name: 'Example.Harness', publisher: 'CN=Example & Company', version: '1.2.3.4', architecture: 'x64', consent: false }
const manifest = renderWindowsIdentityManifest(parseWindowsIdentityConfig({
  name: config.name, publisher: config.publisher, version: config.version, architecture: config.architecture,
  displayName: 'Harness', publisherDisplayName: 'Example',
  executables: [{ id: 'Desktop', path: 'Harness.exe' }], mt: 'C:\\SDK\\mt.exe', makeAppx: 'C:\\SDK\\makeappx.exe',
  assets: { logo: 'C:\\assets\\logo.png', square44: 'C:\\assets\\44.png', square150: 'C:\\assets\\150.png' },
}))

function run(script: string, fixtures: unknown): unknown {
  const prefix = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. $env:DSH_IDENTITY_POLICY
$fixtures = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:DSH_IDENTITY_FIXTURES)) | ConvertFrom-Json
`
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prefix + script, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, DSH_IDENTITY_POLICY: fileURLToPath(new URL('../windows-identity/registration-policy.ps1', import.meta.url)),
      DSH_IDENTITY_FIXTURES: Buffer.from(JSON.stringify(fixtures), 'utf8').toString('base64') },
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout.trim())
}

describe.skipIf(absent)('signed identity registration policy', () => {
  it('binds the descriptor to the actual bounded signed manifest before any deployment action', () => {
    const cases = [
      { name: 'same identity', config, manifest, duplicate: false, accepted: true },
      ...[
        { name: 'Other.Harness' }, { publisher: 'CN=Other Company' }, { version: '1.2.3.5' },
        { architecture: 'arm64' }, { consent: true },
      ].map(change => ({ name: JSON.stringify(change), config: { ...config, ...change }, manifest, duplicate: false, accepted: false })),
      { name: 'duplicate manifest', config, manifest, duplicate: true, accepted: false },
      { name: 'oversized manifest', config, manifest: manifest + ' '.repeat(65536), duplicate: false, accepted: false },
      { name: 'DTD', config, manifest: manifest.replace(/<\?xml[^>]*>/u, '')
        .replace('<Package ', '<!DOCTYPE Package [<!ENTITY example SYSTEM "file:///unreadable">]><Package '), duplicate: false, accepted: false },
      { name: 'ordinary package', config, manifest: manifest.replace('AllowExternalContent>true', 'AllowExternalContent>false'), duplicate: false, accepted: false },
      { name: 'resource package', config, manifest: manifest.replace('ProcessorArchitecture="x64"', 'ProcessorArchitecture="x64" ResourceId="other"'), duplicate: false, accepted: false },
    ]
    const result = run(String.raw`
Add-Type -AssemblyName System.IO.Compression
$outcomes = @()
foreach ($fixture in $fixtures) {
    $buffer = [IO.MemoryStream]::new()
    try {
        $zip = [IO.Compression.ZipArchive]::new($buffer, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            $count = 1
            if ($fixture.duplicate) { $count = 2 }
            for ($i = 0; $i -lt $count; $i++) {
                $entry = $zip.CreateEntry('AppxManifest.xml')
                $writer = [IO.StreamWriter]::new($entry.Open(), [Text.UTF8Encoding]::new($false))
                try { $writer.Write($fixture.manifest) } finally { $writer.Dispose() }
            }
        } finally { $zip.Dispose() }
        $buffer.Position = 0
        $accepted = $true
        try { Assert-DshIdentityManifest -PackageStream $buffer -Config $fixture.config } catch { $accepted = $false }
        $outcomes += @{ name = $fixture.name; accepted = $accepted }
    } finally { $buffer.Dispose() }
}
ConvertTo-Json -InputObject $outcomes -Depth 10 -Compress
`, cases)
    expect(result).toEqual(cases.map(({ name, accepted }) => ({ name, accepted })))
  })

  it('refuses newer versions and other installations before unregistering or requesting consent', () => {
    const root = process.platform === 'win32' ? 'C:\\Harness' : '/Harness'
    const installed = { Name: config.name, Publisher: config.publisher, Version: config.version, Architecture: 'X64', ResourceId: '' }
    const cases = [
      { name: 'exact owner', installed, external: root, mode: 'Exact', accepted: true },
      { name: 'case independent path', installed, external: root.toLowerCase(), mode: 'Exact', accepted: true },
      { name: 'newer version', installed: { ...installed, Version: '2.0.0.0' }, external: root, mode: 'Exact', accepted: false },
      { name: 'older removal', installed: { ...installed, Version: '1.0.0.0' }, external: root, mode: 'Exact', accepted: false },
      { name: 'older upgrade', installed: { ...installed, Version: '1.0.0.0' }, external: root, mode: 'Older', accepted: true },
      { name: 'same version upgrade', installed, external: root, mode: 'Older', accepted: false },
      { name: 'other location', installed, external: root + '-other', mode: 'Exact', accepted: false },
      { name: 'relative location', installed, external: 'Harness', mode: 'Exact', accepted: false },
      ...[{ Name: 'Other.Harness' }, { Publisher: 'CN=Other' }, { Architecture: 'ARM64' }, { ResourceId: 'resource' }]
        .map(change => ({ name: JSON.stringify(change), installed: { ...installed, ...change }, external: root, mode: 'Exact', accepted: false })),
    ]
    const result = run(String.raw`
$outcomes = @()
foreach ($fixture in $fixtures.cases) {
    $accepted = $true
    try { Assert-DshIdentityOwnership -Package $fixture.installed -Config $fixtures.config -ExternalLocation $fixture.external -InstallRoot $fixtures.root -VersionMode $fixture.mode } catch { $accepted = $false }
    $outcomes += @{ name = $fixture.name; accepted = $accepted }
}
ConvertTo-Json -InputObject $outcomes -Depth 10 -Compress
`, { cases, root, config })
    expect(result).toEqual(cases.map(({ name, accepted }) => ({ name, accepted })))
  })
})
