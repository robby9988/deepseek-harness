import { describe, expect, it } from 'vitest'
import { DeviceControlError } from '../src/error.ts'
import { DEFAULT_HIGH_RISK_KEYWORDS_ZH, deviceControlConfig, resolveDeviceControlConfig } from '../src/config.ts'

describe('resolveDeviceControlConfig', () => {
  it('fills every default from an empty mount', () => {
    const config = resolveDeviceControlConfig(undefined)
    expect(config.enableMutations).toBe(false)
    expect(config.privacy).toEqual({
      blockedApps: ['1password', 'bitwarden', 'keepass', 'keepassxc', 'credentialuibroker', 'consent', 'lockapp'],
      blockedWindowClasses: ['credential dialog xaml host', 'windows.ui.core.corewindow.credentialui'],
      blockedPackages: ['banking', 'authenticator', 'passwordmanager', 'password.manager', '1password', 'bitwarden', 'keepass'],
      maskPaddingPx: 4,
    })
    expect(config.risk.autoApproveLowRisk).toBe(true)
    expect(config.risk.highRiskKeywordsZh).toEqual([...DEFAULT_HIGH_RISK_KEYWORDS_ZH])
    expect(config.burst).toEqual({
      quietMs: 250, maxObserveMs: 1_200, minKeyframeGapMs: 150, maxKeyframes: 5, minDirtyRatio: 0.0005, maxAlignedHamming: 4,
    })
    expect(config.feedback).toEqual({
      minNamedNodesForTreeOnly: 1,
      maxTreeOnlyDirtyPct: 15,
      fullAnchorDirtyPct: 55,
      treeDiffCoverTolerancePx: 16,
      somMaxBadges: 40,
      maxTextChars: 32_768,
    })
  })

  it('normalizes identifier lists, drops duplicates, and keeps configured values', () => {
    const config = resolveDeviceControlConfig({
      enableMutations: true,
      privacy: { blockedApps: [' KeePass ', 'keepass', 'Custom.App.exe'], maskPaddingPx: 0 },
      risk: { highRiskKeywordsEn: ['PAY', 'pay'], highRiskApps: ['Chrome '] },
    })
    expect(config.enableMutations).toBe(true)
    expect(config.privacy.blockedApps).toEqual(['keepass', 'custom.app.exe'])
    expect(config.privacy.maskPaddingPx).toBe(0)
    expect(config.risk.highRiskKeywordsEn).toEqual(['pay'])
    expect(config.risk.highRiskApps).toEqual(['chrome'])
  })

  it('rejects empty identifier entries with the field path', () => {
    expect(() => resolveDeviceControlConfig({ privacy: { blockedWindowClasses: ['  '] } }))
      .toThrow(new DeviceControlError('device-control: privacy.blockedWindowClasses entries must be non-empty', 'DEVICE_INVALID_ARGS'))
    expect(() => resolveDeviceControlConfig({ privacy: { blockedPackages: [''] } })).toThrow(/privacy\.blockedPackages/)
    expect(() => resolveDeviceControlConfig({ risk: { highRiskKeywordsZh: [''] } })).toThrow(/risk\.highRiskKeywordsZh/)
    expect(() => resolveDeviceControlConfig({ risk: { highRiskApps: [''] } })).toThrow(/risk\.highRiskApps/)
  })

  it('wraps schema failures as DEVICE_INVALID_ARGS and keeps the cause', () => {
    let caught: unknown
    try {
      resolveDeviceControlConfig({ privacy: { maskPaddingPx: 65 } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DeviceControlError)
    const failure = caught as DeviceControlError
    expect(failure.code).toBe('DEVICE_INVALID_ARGS')
    expect(failure.message).toMatch(/invalid configuration/)
    expect(failure.cause).toBeInstanceOf(Error)
    expect(() => resolveDeviceControlConfig({
      get privacy(): never {
        throw 'not an Error instance'
      },
    })).toThrow(/invalid configuration: not an Error instance/)
  })

  it('rejects cross-field violations the schema cannot express', () => {
    expect(() => resolveDeviceControlConfig({ burst: { quietMs: 1_200, maxObserveMs: 1_200 } }))
      .toThrow(new DeviceControlError('device-control: burst.quietMs must be shorter than burst.maxObserveMs', 'DEVICE_INVALID_ARGS'))
    expect(() => resolveDeviceControlConfig({ feedback: { maxTreeOnlyDirtyPct: 60 } }))
      .toThrow(new DeviceControlError('device-control: feedback.maxTreeOnlyDirtyPct must not exceed feedback.fullAnchorDirtyPct', 'DEVICE_INVALID_ARGS'))
    expect(resolveDeviceControlConfig({ feedback: { maxTreeOnlyDirtyPct: 55 } }).feedback.maxTreeOnlyDirtyPct).toBe(55)
  })

  it('exposes the raw schema for the Loader', () => {
    expect(deviceControlConfig({}).enableMutations).toBe(false)
  })
})
