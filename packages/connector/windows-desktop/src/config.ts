/** Validated deployment settings for local desktop access. */
import z from '@deepseek-ai/schemastery'
import type { DesktopConfig, DesktopUiaConfig } from './types.ts'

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
})

/**
 * Resolve and validate settings before registering tools or starting a process.
 * @param config - Loader-supplied settings.
 * @returns complete limits shared by tools and the worker.
 */
export function resolveDesktopConfig(
  config: Omit<Partial<DesktopConfig>, 'uia'> & { uia?: Partial<DesktopUiaConfig> },
): DesktopConfig {
  const resolved = desktopConfig(config)
  if (resolved.executable.trim().length === 0 || resolved.executable.includes('\0')) {
    throw new Error('windows-desktop: executable must be a non-empty executable name or absolute path')
  }
  for (const [key, value] of Object.entries({ ...resolved, ...resolved.uia })) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      throw new Error(`windows-desktop: ${key} must be a safe integer`)
    }
  }
  if (resolved.uia.maxScanNodes < resolved.uia.maxNodes) {
    throw new Error('windows-desktop: uia.maxScanNodes must be at least uia.maxNodes')
  }
  return resolved
}
