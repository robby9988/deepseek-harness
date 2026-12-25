/** Validated deployment settings for the Windows 11 device-control provider. */
import { DeviceControlError } from '@deepseek-ai/dsh-device-control'
import z from '@deepseek-ai/schemastery'

/** Bounded UI Automation traversal and snapshot lifetime settings. */
export interface DeviceWin32UiaConfig {
  /** Maximum returned UIA nodes in one snapshot. */
  readonly maxNodes: number
  /** Maximum visited UIA nodes including filtered nodes. */
  readonly maxScanNodes: number
  /** Maximum child depth below the selected window. */
  readonly maxDepth: number
  /** Native UIA provider connection wait in milliseconds. */
  readonly connectionTimeoutMs: number
  /** Native UIA provider transaction wait in milliseconds. */
  readonly transactionTimeoutMs: number
  /** Maximum age of one retained native snapshot in milliseconds. */
  readonly snapshotTtlMs: number
}

/** Windows Graphics Capture and multi-frame burst resource budgets. */
export interface DeviceWin32CaptureConfig {
  /** Enable WGC window capture and post-action burst observation. */
  readonly enabled: boolean
  /** Maximum wait for the first frame in milliseconds. */
  readonly timeoutMs: number
  /** Maximum pixels in one complete source frame before cropping. */
  readonly maxFramePixels: number
  /** Maximum pixels in one encoded PNG image. */
  readonly maxImagePixels: number
  /** Maximum width or height in physical pixels. */
  readonly maxDimension: number
  /** Maximum encoded PNG byte length before base64 framing. */
  readonly maxImageBytes: number
}

/** Local CPU `Windows.Media.Ocr` fallback settings. */
export interface DeviceWin32OcrConfig {
  /** Enable local CPU OCR capability probing and recognition. */
  readonly enabled: boolean
  /** Installed BCP-47 language tag; empty selects user-profile languages. */
  readonly language: string
  /** Maximum complete recognized words in one OCR result. */
  readonly maxWords: number
  /** Append local OCR nodes when a successful UIA snapshot has no named non-root controls. */
  readonly fallbackForEmptyTree: boolean
}

/** Controlled Tier-2 window-message and Tier-3 foreground-input settings. */
export interface DeviceWin32InputConfig {
  /** Permit Tier-2 `post_click` window messages; still high-risk and approval-gated. */
  readonly allowTier2PostClick: boolean
  /** Permit Tier-3 `SendInput` foreground pointer/keyboard actions; still high-risk and approval-gated. */
  readonly allowTier3SendInput: boolean
  /** Optional case-insensitive Win32 window-class allowlist enforced before Tier-2 `post_click`. */
  readonly allowedPostClickClasses: readonly string[]
  /** Cursor displacement in physical pixels that triggers the Tier-3 kill switch, `4..256`. */
  readonly killSwitchMouseDeadbandPx: number
  /** Maximum interval in milliseconds between two physical Esc presses to abort Tier-3 input, `100..2000`. */
  readonly killSwitchEscWindowMs: number
}

/** Capture-excluded click-through HUD overlay settings (`WDA_EXCLUDEFROMCAPTURE`). */
export interface DeviceWin32OverlayConfig {
  /** Show the capture-excluded HUD overlay during Tier-3 foreground input. */
  readonly enabled: boolean
  /** Accent palette: `day` (`#002FA7`) or `night` (`#E62E2D`). */
  readonly theme: 'day' | 'night'
}

/** Complete resolved settings for `@deepseek-ai/dsh-device-win32`. */
export interface DeviceWin32Config {
  /** PowerShell executable used by the bounded top-level window enumeration helper. */
  readonly executable: string
  /** Hard outer deadline for one worker request in milliseconds. */
  readonly timeoutMs: number
  /** Deadline to confirm helper process exit after termination in milliseconds. */
  readonly shutdownTimeoutMs: number
  /** Maximum UTF-8 bytes in one complete worker request frame. */
  readonly maxRequestBytes: number
  /** Maximum UTF-8 bytes in one complete worker response frame. */
  readonly maxResultBytes: number
  /** UI Automation settings. */
  readonly uia: DeviceWin32UiaConfig
  /** WGC capture and burst settings. */
  readonly capture: DeviceWin32CaptureConfig
  /** Local CPU OCR settings. */
  readonly ocr: DeviceWin32OcrConfig
  /** Tier-2 and Tier-3 input settings. */
  readonly input: DeviceWin32InputConfig
  /** HUD overlay settings. */
  readonly overlay: DeviceWin32OverlayConfig
  /** Mirror accepted `device_inspect` snapshots to `desktop:\windows\<decimal HWND>\tree.json`. */
  readonly desktopDrive: boolean
}

/** Partial Loader or caller input accepted by {@link resolveDeviceWin32Config}. */
export interface DeviceWin32ConfigInput {
  /** PowerShell executable used by the bounded top-level window enumeration helper. */
  executable?: string | null
  /** Hard outer deadline for one worker request in milliseconds. */
  timeoutMs?: number | null
  /** Deadline to confirm helper process exit after termination in milliseconds. */
  shutdownTimeoutMs?: number | null
  /** Maximum UTF-8 bytes in one complete worker request frame. */
  maxRequestBytes?: number | null
  /** Maximum UTF-8 bytes in one complete worker response frame. */
  maxResultBytes?: number | null
  /** UI Automation traversal and snapshot lifetime settings. */
  uia?: Partial<DeviceWin32UiaConfig> | null
  /** WGC capture and multi-frame burst resource budgets. */
  capture?: Partial<DeviceWin32CaptureConfig> | null
  /** Local CPU `Windows.Media.Ocr` fallback settings. */
  ocr?: Partial<DeviceWin32OcrConfig> | null
  /** Controlled Tier-2 window-message and Tier-3 foreground-input settings. */
  input?: Partial<DeviceWin32InputConfig> | null
  /** Capture-excluded click-through HUD overlay settings (`WDA_EXCLUDEFROMCAPTURE`). */
  overlay?: Partial<DeviceWin32OverlayConfig> | null
  /** Mirror accepted `device_inspect` snapshots to `desktop:\windows\<decimal HWND>\tree.json`. */
  desktopDrive?: boolean | null
}

/** Schemastery schema for the Windows 11 device provider. */
export const deviceWin32Config = z.object({
  executable: z.string().default('powershell.exe').description('Windows PowerShell or PowerShell 7 executable for window enumeration.'),
  timeoutMs: z.number().min(1).max(300_000).default(15_000).description('Deadline for one worker request, including startup.'),
  shutdownTimeoutMs: z.number().min(1).max(30_000).default(5_000).description('Deadline to confirm worker exit after termination.'),
  maxRequestBytes: z.number().min(1_024).max(16_777_216).default(262_144).description('Maximum UTF-8 bytes in one worker request.'),
  maxResultBytes: z.number().min(1_024).max(16_777_216).default(262_144).description('Maximum UTF-8 bytes in one worker response.'),
  uia: z.object({
    maxNodes: z.number().min(1).max(10_000).default(256).description('Maximum returned UI Automation controls.'),
    maxScanNodes: z.number().min(1).max(100_000).default(2_048).description('Maximum visited UI Automation controls.'),
    maxDepth: z.number().min(1).max(64).default(12).description('Maximum child depth below the target window.'),
    connectionTimeoutMs: z.number().min(1).max(60_000).default(500).description('Native UIA provider connection wait in milliseconds.'),
    transactionTimeoutMs: z.number().min(1).max(60_000).default(2_000).description('Native UIA provider transaction wait in milliseconds.'),
    snapshotTtlMs: z.number().min(1).max(600_000).default(30_000).description('Maximum age of one retained UIA snapshot in milliseconds.'),
  }).default({}),
  capture: z.object({
    enabled: z.boolean().default(true).description('Enable WGC window capture and post-action burst observation.'),
    timeoutMs: z.number().min(1).max(60_000).default(3_000).description('Maximum wait for the first WGC frame in milliseconds.'),
    maxFramePixels: z.number().min(1).max(67_108_864).default(16_777_216).description('Maximum pixels in the source window frame.'),
    maxImagePixels: z.number().min(1).max(67_108_864).default(8_388_608).description('Maximum pixels in one captured PNG image.'),
    maxDimension: z.number().min(1).max(16_384).default(8_192).description('Maximum width or height in physical pixels.'),
    maxImageBytes: z.number().min(1).max(16_777_216).default(2_097_152).description('Maximum encoded PNG bytes before base64 framing.'),
  }).default({}),
  ocr: z.object({
    enabled: z.boolean().default(false).description('Enable CPU-compatible Windows.Media.Ocr recognition.'),
    language: z.string().default('').description('Installed BCP-47 language tag; empty selects user-profile languages.'),
    maxWords: z.number().min(1).max(10_000).default(2_048).description('Maximum complete recognized words.'),
    fallbackForEmptyTree: z.boolean().default(false).description('Append OCR nodes when a UIA snapshot has no named non-root controls.'),
  }).default({}),
  input: z.object({
    allowTier2PostClick: z.boolean().default(false).description('Allow approval-gated Tier-2 Win32 post_click messages.'),
    allowTier3SendInput: z.boolean().default(false).description('Allow approval-gated Tier-3 foreground SendInput actions.'),
    allowedPostClickClasses: z.array(z.string()).default([]).description('Optional case-insensitive Win32 window-class allowlist for post_click.'),
    killSwitchMouseDeadbandPx: z.number().min(4).max(256).default(24).description('Physical cursor displacement in pixels that aborts Tier-3 input.'),
    killSwitchEscWindowMs: z.number().min(100).max(2_000).default(450).description('Double-Esc interval in milliseconds that aborts Tier-3 input.'),
  }).default({}),
  overlay: z.object({
    enabled: z.boolean().default(false).description('Show the capture-excluded HUD overlay during Tier-3 input.'),
    theme: z.union(['day', 'night'] as const).default('day').description('Overlay and Set-of-Mark badge accent palette.'),
  }).default({}),
  desktopDrive: z.boolean().default(false).description('Mirror accepted device_inspect snapshots into a read-only desktop: PowerShell namespace.'),
}) as z<DeviceWin32ConfigInput, DeviceWin32Config>

function assertSafeIntegers(section: string, entries: readonly (readonly [string, number])[]): void {
  for (const [key, value] of entries) {
    if (!Number.isSafeInteger(value)) {
      throw new DeviceControlError(`device-win32: ${section}${key} must be a safe integer`, 'DEVICE_INVALID_ARGS')
    }
  }
}

/**
 * Resolve defaults and validate every single-field and cross-field invariant before spawning workers.
 * @param config - Loader-supplied settings; `undefined` selects every default.
 * @returns complete provider settings.
 */
export function resolveDeviceWin32Config(config: DeviceWin32ConfigInput | undefined): DeviceWin32Config {
  let resolved: DeviceWin32Config
  try {
    resolved = deviceWin32Config(config ?? {})
  } catch (error) {
    throw new DeviceControlError(
      `device-win32: invalid configuration: ${String(error)}`,
      'DEVICE_INVALID_ARGS',
      { cause: error },
    )
  }
  if (resolved.executable.trim().length === 0 || resolved.executable.includes('\0')) {
    throw new DeviceControlError('device-win32: executable must be a non-empty name or path without NUL', 'DEVICE_INVALID_ARGS')
  }
  assertSafeIntegers('', [
    ['timeoutMs', resolved.timeoutMs],
    ['shutdownTimeoutMs', resolved.shutdownTimeoutMs],
    ['maxRequestBytes', resolved.maxRequestBytes],
    ['maxResultBytes', resolved.maxResultBytes],
  ])
  assertSafeIntegers('uia.', [
    ['maxNodes', resolved.uia.maxNodes],
    ['maxScanNodes', resolved.uia.maxScanNodes],
    ['maxDepth', resolved.uia.maxDepth],
    ['connectionTimeoutMs', resolved.uia.connectionTimeoutMs],
    ['transactionTimeoutMs', resolved.uia.transactionTimeoutMs],
    ['snapshotTtlMs', resolved.uia.snapshotTtlMs],
  ])
  assertSafeIntegers('capture.', [
    ['timeoutMs', resolved.capture.timeoutMs],
    ['maxFramePixels', resolved.capture.maxFramePixels],
    ['maxImagePixels', resolved.capture.maxImagePixels],
    ['maxDimension', resolved.capture.maxDimension],
    ['maxImageBytes', resolved.capture.maxImageBytes],
  ])
  assertSafeIntegers('ocr.', [
    ['maxWords', resolved.ocr.maxWords],
  ])
  assertSafeIntegers('input.', [
    ['killSwitchMouseDeadbandPx', resolved.input.killSwitchMouseDeadbandPx],
    ['killSwitchEscWindowMs', resolved.input.killSwitchEscWindowMs],
  ])
  if (resolved.uia.maxScanNodes < resolved.uia.maxNodes) {
    throw new DeviceControlError('device-win32: uia.maxScanNodes must be at least uia.maxNodes', 'DEVICE_INVALID_ARGS')
  }
  if (resolved.ocr.language !== '' && !/^[A-Za-z0-9-]{1,85}$/.test(resolved.ocr.language)) {
    throw new DeviceControlError('device-win32: ocr.language must be empty or a bounded BCP-47 tag', 'DEVICE_INVALID_ARGS')
  }
  if (resolved.ocr.fallbackForEmptyTree && !resolved.ocr.enabled) {
    throw new DeviceControlError('device-win32: ocr.fallbackForEmptyTree requires ocr.enabled', 'DEVICE_INVALID_ARGS')
  }
  if (resolved.input.allowedPostClickClasses.length > 64) {
    throw new DeviceControlError('device-win32: input.allowedPostClickClasses supports at most 64 entries', 'DEVICE_INVALID_ARGS')
  }
  const classes = resolved.input.allowedPostClickClasses.map((entry) => {
    const trimmed = entry.trim()
    if (trimmed.length === 0 || trimmed.length > 256 || trimmed.includes('\0')) {
      throw new DeviceControlError('device-win32: input.allowedPostClickClasses entries must be bounded non-empty strings without NUL', 'DEVICE_INVALID_ARGS')
    }
    return trimmed
  })
  return {
    ...resolved,
    input: {
      ...resolved.input,
      allowedPostClickClasses: classes,
    },
  }
}
