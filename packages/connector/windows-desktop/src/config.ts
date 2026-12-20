/** Validated deployment settings for local desktop access. */
import z from '@deepseek-ai/schemastery'
import type { DesktopCaptureConfig, DesktopConfig, DesktopUiaConfig, DesktopOcrConfig, DesktopNotificationConfig } from './types.ts'

/** Configurable budgets; enabling mutations still requires per-call approval. */
export const desktopConfig = z.object({
  executable: z.string().default('powershell.exe').description('Windows PowerShell or PowerShell 7 executable.'),
  timeoutMs: z.number().min(1).max(300_000).default(15_000).description('Deadline for one desktop request, including worker startup.'),
  shutdownTimeoutMs: z.number().min(1).max(30_000).default(5_000).description('Deadline to confirm the worker has exited after cancellation.'),
  maxItems: z.number().min(1).max(10_000).default(200).description('Maximum listed items or scanned Word paragraphs per request.'),
  maxCells: z.number().min(1).max(100_000).default(10_000).description('Maximum cells in a contiguous Excel range.'),
  maxTextChars: z.number().min(1).max(1_000_000).default(32_768).description('Maximum characters in an input text field.'),
  maxResultBytes: z.number().min(1_024).max(16_777_216).default(262_144).description('Maximum UTF-8 bytes in a complete worker response.'),
  maxRequestBytes: z.number().min(1_024).max(16_777_216).default(262_144).description('Maximum UTF-8 bytes in a complete worker request.'),
  enableMutations: z.boolean().default(false).description('Expose desktop writes, each requiring approval from the host.'),
  uia: z.object({
    enabled: z.boolean().default(false).description('Expose UI Automation through a separate managed worker.'),
    backend: z.union(['auto', 'native', 'powershell'] as const).default('auto').description('UIA backend; auto falls back to PowerShell only when the native startup probe is unavailable.'),
    maxNodes: z.number().min(1).max(10_000).default(256).description('Maximum returned UI Automation controls.'),
    maxScanNodes: z.number().min(1).max(100_000).default(2_048).description('Maximum visited UI Automation controls.'),
    maxDepth: z.number().min(1).max(64).default(12).description('Maximum child depth below the selected window.'),
    connectionTimeoutMs: z.number().min(1).max(60_000).default(500).description('Native UIA provider connection wait in milliseconds; PowerShell uses the outer request deadline.'),
    transactionTimeoutMs: z.number().min(1).max(60_000).default(2_000).description('Native UIA provider transaction wait in milliseconds; PowerShell uses the outer request deadline.'),
    snapshotTtlMs: z.number().min(1).max(600_000).default(30_000).description('Maximum age of the single retained snapshot.'),
  }).default({}),
  desktopDrive: z.boolean().default(false).description('Mirror accepted UIA snapshots into a read-only desktop: PowerShell namespace.'),
  ocr: z.object({
    enabled: z.boolean().default(false).description('Enable text-only Windows CPU OCR; requires package identity and an installed recognition language.'),
    language: z.string().default('').description('Installed BCP-47 OCR language; empty uses user-profile language selection.'),
    maxWords: z.number().min(1).max(10_000).default(2_048).description('Maximum complete recognized words in one result.'),
    fallbackForEmptyTree: z.boolean().default(false).description('Add local OCR to a successful UIA snapshot with no named non-root controls.'),
  }).default({}),
  notifications: z.object({
    enabled: z.boolean().default(false).description('Listen for new OS notifications only when package identity and user permission are present.'),
    maxQueued: z.number().min(1).max(4_096).default(256).description('Maximum queued native notification ids.'),
    waitMs: z.number().min(1).max(30_000).default(5_000).description('Maximum native wait for a new notification before rechecking permission.'),
    appIds: z.array(z.string()).default([]).description('Exact AppUserModelIDs permitted to become automatic model input.'),
    forwardToSession: z.string().default('').description('Existing live Session id to wake; empty emits events without forwarding to a model.'),
    maxForwardsPerMinute: z.number().min(1).max(600).default(10).description('Maximum automatic notices within a rolling minute.'),
  }).default({}),
  capture: z.object({
    enabled: z.boolean().default(false).description('Expose read-only capture of an explicitly identified window.'),
    timeoutMs: z.number().min(1).max(60_000).default(3_000).description('Maximum wait for the first frame, within the desktop request deadline.'),
    maxFramePixels: z.number().min(1).max(67_108_864).default(16_777_216).description('Maximum source window pixels before cropping.'),
    maxImagePixels: z.number().min(1).max(67_108_864).default(8_388_608).description('Maximum pixels in the captured region.'),
    maxDimension: z.number().min(1).max(16_384).default(8_192).description('Maximum source or region width and height in physical pixels.'),
    maxImageBytes: z.number().min(1).max(16_777_216).default(2_097_152).description('Maximum encoded PNG bytes before JSON base64 expansion.'),
  }).default({}),
})

/**
 * Resolve and validate settings before registering tools or starting a process.
 * @param config - Loader-supplied settings.
 * @returns complete limits shared by tools and the worker.
 */
export function resolveDesktopConfig(
  config: Omit<Partial<DesktopConfig>, 'uia' | 'capture' | 'ocr' | 'notifications'> & { uia?: Partial<DesktopUiaConfig>; capture?: Partial<DesktopCaptureConfig>; ocr?: Partial<DesktopOcrConfig>; notifications?: Partial<DesktopNotificationConfig> },
): DesktopConfig {
  const resolved = desktopConfig(config)
  if (resolved.executable.trim().length === 0 || resolved.executable.includes('\0')) {
    throw new Error('windows-desktop: executable must be a non-empty executable name or absolute path')
  }
  for (const fields of [resolved, resolved.uia, resolved.capture, resolved.ocr, resolved.notifications]) {
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        throw new Error(`windows-desktop: ${key} must be a safe integer`)
      }
    }
  }
  if (resolved.uia.maxScanNodes < resolved.uia.maxNodes) {
    throw new Error('windows-desktop: uia.maxScanNodes must be at least uia.maxNodes')
  }
  if (resolved.ocr.language !== '' && !/^[A-Za-z0-9-]{1,85}$/.test(resolved.ocr.language)) {
    throw new Error('windows-desktop: ocr.language must be empty or a bounded BCP-47 language tag')
  }
  if (resolved.notifications.enabled && (resolved.notifications.waitMs >= resolved.timeoutMs || resolved.maxResultBytes < 1_536)) {
    throw new Error('windows-desktop: notifications.waitMs must be below timeoutMs and maxResultBytes must be at least 1536')
  }
  if (resolved.notifications.appIds.length > 100 || resolved.notifications.appIds.some(id => id.length === 0 || id.length > 512 || id.includes('\0'))) {
    throw new Error('windows-desktop: notifications.appIds must contain at most 100 exact bounded app identifiers')
  }
  if (resolved.notifications.forwardToSession.length > 256 || resolved.notifications.forwardToSession.includes('\0')
    || (resolved.notifications.forwardToSession !== '' && resolved.notifications.appIds.length === 0)) {
    throw new Error('windows-desktop: notification forwarding requires a bounded Session id and explicit appIds')
  }
  if (resolved.desktopDrive && !resolved.uia.enabled) throw new Error('windows-desktop: desktopDrive requires uia.enabled')
  if (resolved.ocr.fallbackForEmptyTree && (!resolved.ocr.enabled || !resolved.uia.enabled)) {
    throw new Error('windows-desktop: OCR tree fallback requires ocr.enabled and uia.enabled')
  }
  return resolved
}
