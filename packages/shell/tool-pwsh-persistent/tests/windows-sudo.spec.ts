import { describe, expect, it } from 'vitest'
import { parseWindowsSudoCapability, windowsSudoCommand } from '../src/windows-sudo.ts'
import { sudoCapability } from './windows-fixture.ts'

describe('Windows sudo private capability and command encoding', () => {
  it('keeps quotes, interpolation syntax and Unicode inside one approved encoded command', () => {
    const command = 'Write-Output "中文 ` $HOME"; Get-Item -LiteralPath "C:\\a\'b"'
    const invocation = windowsSudoCommand({ ...sudoCapability, path: "C:\\test'path\\sudo.exe" }, command)
    expect(invocation).toContain("& 'C:\\test''path\\sudo.exe' --inline '")
    expect(invocation).not.toContain(command)
    const encoded = /-EncodedCommand '([^']+)'$/.exec(invocation)?.[1]
    expect(encoded).toBeDefined()
    expect(Buffer.from(encoded ?? '', 'base64').toString('utf16le')).toContain(command)
    expect(invocation).not.toContain('--preserve-env')
  })

  it('rejects unbounded, relative-path and unsupported capability data', () => {
    expect(parseWindowsSudoCapability(JSON.stringify(sudoCapability))).toEqual(sudoCapability)
    for (const change of [{ path: 'sudo.exe' }, { pwsh: 'C:\\bad\0.exe' }, { mode: 99 }, { policy: '3' }, { extra: 1 }]) {
      expect(() => parseWindowsSudoCapability(JSON.stringify({ ...sudoCapability, ...change }))).toThrow()
    }
    expect(() => parseWindowsSudoCapability('x'.repeat(8193))).toThrow('budget')
  })
})
