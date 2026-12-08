/** Public identity inputs and single-attempt MSIX publication require no Windows or signing hardware. */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseWindowsIdentityConfig, renderWindowsExecutableIdentity, renderWindowsIdentityManifest } from '../windows-identity/build.mjs'
import { completeWindowsMsixSignature } from '../windows-identity/sign-msix.mjs'

const input = {
  name: 'Example.Harness', publisher: 'CN=Example & Company', version: '1.2.3.4', architecture: 'x64',
  displayName: 'Harness', publisherDisplayName: 'Example',
  executables: [{ id: 'Desktop', path: 'Harness.exe' }, { id: 'Runtime', path: 'resources/runtime/node.exe' }],
  mt: 'C:\\SDK\\mt.exe', makeAppx: 'C:\\SDK\\makeappx.exe',
  assets: { logo: 'C:\\assets\\logo.png', square44: 'C:\\assets\\44.png', square150: 'C:\\assets\\150.png' },
}

it('keeps OCR identity independent of opt-in notification capability and CoreWindow consent', () => {
  const config = parseWindowsIdentityConfig(input)
  const manifest = renderWindowsIdentityManifest(config)
  expect(manifest).toContain('Publisher="CN=Example &amp; Company"')
  expect(manifest).toContain('<uap10:AllowExternalContent>true</uap10:AllowExternalContent>')
  expect(manifest).toContain('Executable="resources\\runtime\\node.exe"')
  expect(manifest).not.toContain('userNotificationListener')
  expect(renderWindowsExecutableIdentity(config, 'Runtime')).toContain('packageName="Example.Harness" applicationId="Runtime"')
  const consent = renderWindowsIdentityManifest(parseWindowsIdentityConfig({ ...input,
    consentExecutable: 'C:\\build\\consent.exe', consentDisplayName: 'Harness notification access' }))
  expect(consent).toContain('<uap3:Capability Name="userNotificationListener" />')
  expect(consent).toContain('Id="NotificationConsent" Executable="resources\\windows-identity\\payload\\DshNotificationConsent.exe" EntryPoint="Dsh.NotificationConsent" uap10:TrustLevel="appContainer" uap10:RuntimeBehavior="windowsApp"')
})

it.each([
  { name: 'x' }, { architecture: 'ia32' }, { version: '1.2.3' }, { version: '1.65536.0.0' }, { version: '0.1.0.0' },
  { publisher: 'CN=A\nB' }, { tokenPin: 'must-not-be-here' }, { mt: 'mt.exe' }, { commandTimeoutMs: 0 },
  { executables: [{ id: 'App', path: '../escape.exe' }] }, { executables: [{ id: 'App', path: '/absolute.exe' }] },
  { executables: [{ id: 'App', path: 'resources/app.asar.unpacked/node.exe' }] },
  { executables: [{ id: 'NotificationConsent', path: 'a.exe' }] },
  { executables: [{ id: 'App', path: 'a.exe' }, { id: 'APP', path: 'b.exe' }] },
  { executables: [{ id: 'App', path: 'a.exe' }, { id: 'Other', path: 'A.exe' }] },
  { consentExecutable: 'C:\\build\\consent.exe' }, { consentDisplayName: 'Unbound' },
])('rejects invalid deployment input %j before invoking SDK tools', (invalid) => {
  expect(() => parseWindowsIdentityConfig({ ...input, ...invalid })).toThrow('Windows identity:')
})

it.each(['success', 'sign-failure', 'untrusted', 'missing-timestamp', 'changed-input'] as const)(
  'publishes only a complete MSIX and never retries on %s', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-identity-sign-'))
    const file = join(root, 'identity.msix')
    await writeFile(file, 'unsigned package')
    const sign = vi.fn(async (candidate: string) => {
      await writeFile(candidate, 'signed timestamped package')
      if (mode === 'sign-failure') throw new Error('hardware rejected')
      if (mode === 'changed-input') await writeFile(file, 'concurrent change')
    })
    const inspect = vi.fn(async () => ({ status: mode === 'untrusted' ? 'NotTrusted' : 'Valid',
      timestamped: mode !== 'missing-timestamp', thumbprint: 'ABCD' }))
    const record = vi.fn()
    try {
      const result = completeWindowsMsixSignature(file, { sign, inspect, record, thumbprint: 'abcd' })
      if (mode === 'success') {
        await result
        expect(await readFile(file, 'utf8')).toBe('signed timestamped package')
        expect(await readdir(root)).toEqual(['identity.msix'])
      } else {
        await expect(result).rejects.toThrow()
        expect(await readFile(file, 'utf8')).toBe(mode === 'changed-input' ? 'concurrent change' : 'unsigned package')
        expect((await readdir(root)).some(name => name.startsWith('.identity-sign-'))).toBe(true)
      }
      expect(sign).toHaveBeenCalledTimes(1)
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ type: mode === 'success' ? 'identity-signature-success' : 'identity-signature-failure' }))
    } finally { await rm(root, { recursive: true, force: true }) }
  },
)
