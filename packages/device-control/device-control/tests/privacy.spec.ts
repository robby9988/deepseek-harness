import { describe, expect, it } from 'vitest'
import { resolveDeviceControlConfig } from '../src/config.ts'
import { DeviceControlError } from '../src/error.ts'
import {
  assertPackageAllowed,
  assertTargetAllowed,
  extractSensitiveMaskRects,
  identifierBlocked,
  normalizeIdentifier,
  targetBlockReason,
} from '../src/privacy.ts'
import { node, rect, snapshot, target } from './fixtures.ts'

const config = resolveDeviceControlConfig({})

describe('identifier normalization', () => {
  it('trims, lowercases, and strips a trailing .exe', () => {
    expect(normalizeIdentifier(' KeePassXC.EXE ')).toBe('keepassxc')
    expect(normalizeIdentifier('Credential Dialog Xaml Host')).toBe('credential dialog xaml host')
    expect(normalizeIdentifier('com.android.chrome')).toBe('com.android.chrome')
  })

  it('matches deny-list entries by substring', () => {
    expect(identifierBlocked('keepassxc', ['keepass'])).toBe(true)
    expect(identifierBlocked('notepad', ['keepass'])).toBe(false)
  })
})

describe('target deny-list', () => {
  it('blocks password managers by application identifier', () => {
    const denied = target({ appIdentifier: 'KeePassXC.exe' })
    expect(targetBlockReason(denied, config)).toBe('application "keepassxc"')
    expect(() => { assertTargetAllowed(denied, config) }).toThrow(
      new DeviceControlError('device-control: application "keepassxc" is blocked by the privacy deny-list', 'DEVICE_PRIVACY_BLOCKED'),
    )
  })

  it('blocks credential prompts by window class', () => {
    const denied = target({ appIdentifier: 'explorer', win32: { windowHandle: '0x0001041A', processId: 2, windowClass: 'Windows.UI.Core.CoreWindow.CredentialUI', integrityLevel: 'system' } })
    expect(targetBlockReason(denied, config)).toBe('window class "windows.ui.core.corewindow.credentialui"')
  })

  it('blocks by application user model id', () => {
    const denied = target({ win32: { windowHandle: '66552', processId: 2, windowClass: 'Chrome_WidgetWin_1', integrityLevel: 'medium', aumid: 'Banking.App_m1234!App' } })
    expect(targetBlockReason(denied, config)).toBe('application user model id "banking.app_m1234!app"')
  })

  it('blocks mobile packages and allows unrelated targets', () => {
    const denied = target({ kind: 'android', appIdentifier: 'launcher', mobile: { packageName: 'com.example.Authenticator', displayId: 0, isVirtualDisplay: false, screenLocked: false } })
    expect(targetBlockReason(denied, config)).toBe('package "com.example.authenticator"')
    expect(targetBlockReason({ ...denied, mobile: { ...denied.mobile!, packageName: 'com.example.bitwarden' } }, resolveDeviceControlConfig({ privacy: { blockedPackages: [] } }))).toBe('package "com.example.bitwarden"')
    expect(targetBlockReason({ ...denied, mobile: { ...denied.mobile!, packageName: 'com.example.notes' } }, config)).toBeUndefined()
    expect(targetBlockReason(target(), config)).toBeUndefined()
    expect(targetBlockReason(target({ win32: { windowHandle: '66552', processId: 2, windowClass: 'Notepad', integrityLevel: 'unknown' } }), config)).toBeUndefined()
    expect(targetBlockReason(target({ win32: { windowHandle: '0x103A2', processId: 2, windowClass: 'Notepad', integrityLevel: 'medium', aumid: 'Microsoft.Windows.Notepad_abc!App' } }), config)).toBeUndefined()
    expect(() => { assertTargetAllowed(target(), config) }).not.toThrow()
  })

  it('refuses denied packages before launch_app', () => {
    expect(() => { assertPackageAllowed('com.bank.Banking', config) }).toThrow(
      new DeviceControlError('device-control: package "com.bank.banking" is blocked by the privacy deny-list', 'DEVICE_PRIVACY_BLOCKED'),
    )
    expect(() => { assertPackageAllowed('com.example.1password', resolveDeviceControlConfig({ privacy: { blockedPackages: [] } })) }).toThrow(/privacy deny-list/)
    expect(() => { assertPackageAllowed('com.example.notes', config) }).not.toThrow()
  })
})

describe('extractSensitiveMaskRects', () => {
  it('pads password and sensitive controls and clamps them to the target bounds', () => {
    const masks = extractSensitiveMaskRects(snapshot({
      nodes: [
        node({ shortId: 'a', role: 'input', password: true, physicalBox: rect(2, 3, 10, 10) }),
        node({ shortId: 'b', role: 'text', sensitive: true, physicalBox: rect(990, 790, 50, 50) }),
        node({ shortId: 'c', role: 'button', physicalBox: rect(10, 10, 10, 10) }),
        node({ shortId: 'd', role: 'input', sensitive: true, physicalBox: rect(1200, 1200, 10, 10) }),
      ],
    }), config)
    expect(masks).toEqual([{ x: 0, y: 0, width: 16, height: 17 }, { x: 986, y: 786, width: 14, height: 14 }])
  })

  it('deduplicates identical rectangles and merges overlapping ones across passes', () => {
    const masks = extractSensitiveMaskRects(snapshot({
      nodes: [
        node({ shortId: 'a', password: true, physicalBox: rect(10, 10, 10, 10) }),
        node({ shortId: 'b', password: true, physicalBox: rect(10, 10, 10, 10) }),
        node({ shortId: 'c', password: true, physicalBox: rect(10, 30, 10, 10) }),
        node({ shortId: 'bridge', password: true, physicalBox: rect(10, 14, 10, 20) }),
      ],
    }), resolveDeviceControlConfig({ privacy: { maskPaddingPx: 0 } }))
    expect(masks).toEqual([{ x: 10, y: 10, width: 10, height: 30 }])
  })

  it('returns nothing for a tree without sensitive controls', () => {
    expect(extractSensitiveMaskRects(snapshot({ nodes: [node({ shortId: 'a' })] }), config)).toEqual([])
  })
})
