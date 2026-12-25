/** Validated deployment settings for the device-control gateway. */
import z from '@deepseek-ai/schemastery'
import { DeviceControlError } from './error.ts'

/** Default denied Windows applications: password managers and system credential or lock surfaces. */
export const DEFAULT_BLOCKED_APPS: readonly string[] = [
  '1password', 'bitwarden', 'keepass', 'keepassxc', 'credentialuibroker', 'consent', 'lockapp',
]

/** Default denied Win32 window classes that host credential or UAC prompts. */
export const DEFAULT_BLOCKED_WINDOW_CLASSES: readonly string[] = [
  'Credential Dialog Xaml Host', 'Windows.UI.Core.CoreWindow.CredentialUI',
]

/** Default denied mobile package patterns: banking, authenticator, and password-manager applications. */
export const DEFAULT_BLOCKED_PACKAGES: readonly string[] = [
  'banking', 'authenticator', 'passwordmanager', 'password.manager', '1password', 'bitwarden', 'keepass',
]

/** Default high-risk Windows applications: messaging, mail, browser, terminal, settings, and Explorer executables. */
export const DEFAULT_HIGH_RISK_APPS: readonly string[] = [
  'wechat', 'weixin', 'qq', 'whatsapp', 'telegram', 'slack', 'teams', 'discord', 'outlook', 'thunderbird', 'mail',
  'chrome', 'msedge', 'firefox', 'brave', 'opera', 'iexplore',
  'powershell', 'pwsh', 'cmd', 'windowsterminal', 'wt',
  'systemsettings', 'control', 'explorer',
]

/** Default English keywords whose presence in a control, its ancestors, or the window title raises the risk level. */
export const DEFAULT_HIGH_RISK_KEYWORDS_EN: readonly string[] = [
  'pay', 'transfer', 'checkout', 'delete', 'remove', 'format', 'send', 'publish', 'submit', 'install', 'uninstall', 'grant', 'sign out',
]

/** Default Chinese keywords with the same semantics as {@link DEFAULT_HIGH_RISK_KEYWORDS_EN}. */
export const DEFAULT_HIGH_RISK_KEYWORDS_ZH: readonly string[] = [
  '支付', '付款', '转账', '下单', '购买', '删除', '清空', '格式化', '发送', '发布', '提交', '安装', '卸载', '授权', '退出', '修改密码',
]

/** Privacy deny-list and masking settings. */
export interface DeviceControlPrivacyConfig {
  /** Application identifiers the gateway refuses to inspect, capture, operate, or list; matched case-insensitively by substring. */
  readonly blockedApps: readonly string[]
  /** Win32 window classes the gateway refuses; matched case-insensitively by substring. */
  readonly blockedWindowClasses: readonly string[]
  /** Mobile package name patterns the gateway refuses, including for `launch_app`; matched case-insensitively by substring. */
  readonly blockedPackages: readonly string[]
  /** Padding in physical pixels around every password or sensitive control rectangle before masking, `0..64`. */
  readonly maskPaddingPx: number
}

/** Risk-tier settings. */
export interface DeviceControlRiskConfig {
  /** Approve low-risk semantic actions automatically; `false` routes every action to a human decision. */
  readonly autoApproveLowRisk: boolean
  /** English keywords that raise `invoke`, `set_value`, `toggle`, and `select` to high risk. */
  readonly highRiskKeywordsEn: readonly string[]
  /** Chinese keywords that raise `invoke`, `set_value`, `toggle`, and `select` to high risk. */
  readonly highRiskKeywordsZh: readonly string[]
  /** Applications on which semantic actions always require approval; matched case-insensitively by substring. */
  readonly highRiskApps: readonly string[]
}

/** Multi-frame burst capture settings consumed by providers. */
export interface DeviceControlBurstConfig {
  /** Consecutive unchanged milliseconds that end a burst early; must be shorter than `maxObserveMs`. */
  readonly quietMs: number
  /** Longest burst observation window after an action, in milliseconds. */
  readonly maxObserveMs: number
  /** Minimum spacing between two recorded keyframes, in milliseconds. */
  readonly minKeyframeGapMs: number
  /** Maximum keyframes one burst records. */
  readonly maxKeyframes: number
  /** Smallest changed-pixel fraction that counts as a dirty frame, `0..1`. */
  readonly minDirtyRatio: number
  /** Maximum perceptual-hash Hamming distance treated as the same frame. */
  readonly maxAlignedHamming: number
}

/** Cross-modal feedback planning settings. */
export interface DeviceControlFeedbackConfig {
  /** Named non-root controls a tree needs before it can carry feedback without an image. */
  readonly minNamedNodesForTreeOnly: number
  /** Largest changed-pixel percentage that still returns tree-only feedback when every dirty box maps to a changed control. */
  readonly maxTreeOnlyDirtyPct: number
  /** Changed-pixel percentage above which feedback requires a full anchor image. */
  readonly fullAnchorDirtyPct: number
  /** Pixels a changed control box may be expanded by to cover a dirty visual box. */
  readonly treeDiffCoverTolerancePx: number
  /** Maximum numbered set-of-mark badges one feedback image carries. */
  readonly somMaxBadges: number
  /** Maximum characters of any text field in model-visible XML. */
  readonly maxTextChars: number
}

/** Complete settings after defaults and cross-field validation. */
export interface DeviceControlConfig {
  /** Allow device actions; high-risk actions still require approval. */
  readonly enableMutations: boolean
  /** Out-of-band deny-list and masking settings. */
  readonly privacy: DeviceControlPrivacyConfig
  /** Risk-tier settings. */
  readonly risk: DeviceControlRiskConfig
  /** Multi-frame burst capture settings consumed by providers. */
  readonly burst: DeviceControlBurstConfig
  /** Cross-modal feedback planning settings. */
  readonly feedback: DeviceControlFeedbackConfig
}

/** Settings as supplied by a Loader or test caller; every field is optional and defaults apply. */
export interface DeviceControlConfigInput {
  /** Allow device actions; high-risk actions still require approval. */
  enableMutations?: boolean | null
  /** Out-of-band deny-list and masking settings. */
  privacy?: Partial<DeviceControlPrivacyConfig> | null
  /** Risk-tier settings. */
  risk?: Partial<DeviceControlRiskConfig> | null
  /** Multi-frame burst capture settings consumed by providers. */
  burst?: Partial<DeviceControlBurstConfig> | null
  /** Cross-modal feedback planning settings. */
  feedback?: Partial<DeviceControlFeedbackConfig> | null
}

/** Privacy, risk, burst, and feedback settings; every field has a default so an empty mount is valid. */
export const deviceControlConfig = z.object({
  enableMutations: z.boolean().default(false),
  privacy: z.object({
    blockedApps: z.array(z.string()).default([...DEFAULT_BLOCKED_APPS]),
    blockedWindowClasses: z.array(z.string()).default([...DEFAULT_BLOCKED_WINDOW_CLASSES]),
    blockedPackages: z.array(z.string()).default([...DEFAULT_BLOCKED_PACKAGES]),
    maskPaddingPx: z.number().min(0).max(64).step(1).default(4),
  }).default({}),
  risk: z.object({
    autoApproveLowRisk: z.boolean().default(true),
    highRiskKeywordsEn: z.array(z.string()).default([...DEFAULT_HIGH_RISK_KEYWORDS_EN]),
    highRiskKeywordsZh: z.array(z.string()).default([...DEFAULT_HIGH_RISK_KEYWORDS_ZH]),
    highRiskApps: z.array(z.string()).default([...DEFAULT_HIGH_RISK_APPS]),
  }).default({}),
  burst: z.object({
    quietMs: z.number().min(1).max(60_000).step(1).default(250),
    maxObserveMs: z.number().min(1).max(60_000).step(1).default(1_200),
    minKeyframeGapMs: z.number().min(0).max(60_000).step(1).default(150),
    maxKeyframes: z.number().min(1).max(32).step(1).default(5),
    minDirtyRatio: z.number().min(0).max(1).default(0.0005),
    maxAlignedHamming: z.number().min(0).max(64).step(1).default(4),
  }).default({}),
  feedback: z.object({
    minNamedNodesForTreeOnly: z.number().min(0).max(10_000).step(1).default(1),
    maxTreeOnlyDirtyPct: z.number().min(0).max(100).default(15),
    fullAnchorDirtyPct: z.number().min(0).max(100).default(55),
    treeDiffCoverTolerancePx: z.number().min(0).max(1_024).step(1).default(16),
    somMaxBadges: z.number().min(1).max(500).step(1).default(40),
    maxTextChars: z.number().min(1).max(1_000_000).step(1).default(32_768),
  }).default({}),
}) as z<DeviceControlConfigInput, DeviceControlConfig>

/**
 * Normalize one deny-list or risk list: trim, lowercase, drop duplicates, and reject empty entries.
 * @param field - configuration path reported in the failure message.
 * @param values - entries as configured.
 * @returns normalized entries in first-seen order.
 */
function identifierList(field: string, values: readonly string[]): string[] {
  const normalized = new Set<string>()
  for (const value of values) {
    const entry = value.trim().toLowerCase()
    if (entry.length === 0) {
      throw new DeviceControlError(`device-control: ${field} entries must be non-empty`, 'DEVICE_INVALID_ARGS')
    }
    normalized.add(entry)
  }
  return [...normalized]
}

/**
 * Resolve defaults and validate every setting before the service registers providers.
 * Schemastery enforces types and ranges; this step normalizes identifier lists and
 * checks the cross-field invariants `quietMs < maxObserveMs` and
 * `maxTreeOnlyDirtyPct <= fullAnchorDirtyPct`.
 * @param config - Loader-supplied settings; `undefined` selects every default.
 * @returns complete settings shared by the gateway and its providers.
 */
export function resolveDeviceControlConfig(config: DeviceControlConfigInput | undefined): DeviceControlConfig {
  let resolved: DeviceControlConfig
  try {
    resolved = deviceControlConfig(config ?? {})
  } catch (error) {
    throw new DeviceControlError(`device-control: invalid configuration: ${error instanceof Error ? error.message : String(error)}`, 'DEVICE_INVALID_ARGS', { cause: error })
  }
  const privacy = {
    ...resolved.privacy,
    blockedApps: identifierList('privacy.blockedApps', resolved.privacy.blockedApps),
    blockedWindowClasses: identifierList('privacy.blockedWindowClasses', resolved.privacy.blockedWindowClasses),
    blockedPackages: identifierList('privacy.blockedPackages', resolved.privacy.blockedPackages),
  }
  const risk = {
    ...resolved.risk,
    highRiskKeywordsEn: identifierList('risk.highRiskKeywordsEn', resolved.risk.highRiskKeywordsEn),
    highRiskKeywordsZh: identifierList('risk.highRiskKeywordsZh', resolved.risk.highRiskKeywordsZh),
    highRiskApps: identifierList('risk.highRiskApps', resolved.risk.highRiskApps),
  }
  if (resolved.burst.quietMs >= resolved.burst.maxObserveMs) {
    throw new DeviceControlError('device-control: burst.quietMs must be shorter than burst.maxObserveMs', 'DEVICE_INVALID_ARGS')
  }
  if (resolved.feedback.maxTreeOnlyDirtyPct > resolved.feedback.fullAnchorDirtyPct) {
    throw new DeviceControlError('device-control: feedback.maxTreeOnlyDirtyPct must not exceed feedback.fullAnchorDirtyPct', 'DEVICE_INVALID_ARGS')
  }
  return { ...resolved, privacy, risk }
}
