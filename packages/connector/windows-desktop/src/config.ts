/** Validated deployment settings for local Office, clipboard, CIM, and notification access. */
import z from '@deepseek-ai/schemastery'
import type { DesktopConfig, DesktopNotificationConfig } from './types.ts'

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
  notifications: z.object({
    enabled: z.boolean().default(false).description('Listen for new OS notifications only when package identity and user permission are present.'),
    maxQueued: z.number().min(1).max(4_096).default(256).description('Maximum queued native notification ids.'),
    waitMs: z.number().min(1).max(30_000).default(5_000).description('Maximum native wait for a new notification before rechecking permission.'),
    appIds: z.array(z.string()).default([]).description('Exact AppUserModelIDs permitted to become automatic model input.'),
    forwardToSession: z.string().default('').description('Existing live Session id to wake; empty emits events without forwarding to a model.'),
    maxForwardsPerMinute: z.number().min(1).max(600).default(10).description('Maximum automatic notices within a rolling minute.'),
  }).default({}),
})

/**
 * Resolve and validate settings before registering tools or starting a process.
 * @param config - Loader-supplied settings.
 * @returns complete limits shared by tools and the worker.
 */
export function resolveDesktopConfig(
  config: Omit<Partial<DesktopConfig>, 'notifications'> & { notifications?: Partial<DesktopNotificationConfig> },
): DesktopConfig {
  const resolved = desktopConfig(config)
  if (resolved.executable.trim().length === 0 || resolved.executable.includes('\0')) {
    throw new Error('windows-desktop: executable must be a non-empty executable name or absolute path')
  }
  for (const fields of [resolved, resolved.notifications]) {
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        throw new Error(`windows-desktop: ${key} must be a safe integer`)
      }
    }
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
  return resolved
}
