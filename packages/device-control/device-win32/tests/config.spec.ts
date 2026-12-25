import { describe, expect, it } from 'vitest'
import { deviceWin32Config, resolveDeviceWin32Config } from '../src/config.ts'

describe('device-win32 configuration', () => {
  it('resolves safe defaults with capture enabled and dangerous capabilities opt-in', () => {
    const resolved = resolveDeviceWin32Config(undefined)
    expect(resolved.executable).toBe('powershell.exe')
    expect(resolved.timeoutMs).toBe(15_000)
    expect(resolved.shutdownTimeoutMs).toBe(5_000)
    expect(resolved.capture.enabled).toBe(true)
    expect(resolved.ocr.enabled).toBe(false)
    expect(resolved.ocr.fallbackForEmptyTree).toBe(false)
    expect(resolved.input.allowTier2PostClick).toBe(false)
    expect(resolved.input.allowTier3SendInput).toBe(false)
    expect(resolved.input.killSwitchMouseDeadbandPx).toBe(24)
    expect(resolved.input.killSwitchEscWindowMs).toBe(450)
    expect(resolved.overlay.enabled).toBe(false)
    expect(resolved.overlay.theme).toBe('day')
    expect(resolved.desktopDrive).toBe(false)
    expect(deviceWin32Config['~standard'].validate({})).not.toHaveProperty('issues')
  })

  it('normalizes trimmed post-click window classes and accepts valid BCP-47 tags', () => {
    const resolved = resolveDeviceWin32Config({
      ocr: { enabled: true, language: 'en-US', fallbackForEmptyTree: true },
      input: { allowTier2PostClick: true, allowedPostClickClasses: [' Button ', 'CustomWidget'] },
      overlay: { enabled: true, theme: 'night' },
      desktopDrive: true,
    })
    expect(resolved.ocr.language).toBe('en-US')
    expect(resolved.input.allowedPostClickClasses).toEqual(['Button', 'CustomWidget'])
    expect(resolved.overlay.theme).toBe('night')
    expect(resolved.desktopDrive).toBe(true)
  })

  it('rejects invalid schema types, executables, integers, and cross-field invariants loudly', () => {
    expect(() => resolveDeviceWin32Config({ timeoutMs: 0 })).toThrow(/invalid configuration/i)
    expect(() => resolveDeviceWin32Config({ executable: '   ' })).toThrow(/executable/)
    expect(() => resolveDeviceWin32Config({ executable: 'pwsh\0.exe' })).toThrow(/executable/)
    expect(() => resolveDeviceWin32Config({ timeoutMs: 1.5 })).toThrow(/safe integer/)
    expect(() => resolveDeviceWin32Config({ uia: { maxNodes: 100, maxScanNodes: 50 } })).toThrow(/maxScanNodes/)
    expect(() => resolveDeviceWin32Config({ ocr: { language: 'en_US!' } })).toThrow(/ocr\.language/)
    expect(() => resolveDeviceWin32Config({ ocr: { fallbackForEmptyTree: true } })).toThrow(/requires ocr\.enabled/)
    expect(() => resolveDeviceWin32Config({ input: { allowedPostClickClasses: Array(65).fill('Cls') } })).toThrow(/at most 64/)
    expect(() => resolveDeviceWin32Config({ input: { allowedPostClickClasses: ['  '] } })).toThrow(/non-empty/)
    expect(() => resolveDeviceWin32Config({ input: { allowedPostClickClasses: ['a\0b'] } })).toThrow(/non-empty/)
  })
})
