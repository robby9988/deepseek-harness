/** Validated deployment settings for local desktop access. */
import z from '@deepseek-ai/schemastery'
import type { DesktopConfig } from './types.ts'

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
})

/**
 * Resolve and validate settings before registering tools or starting a process.
 * @param config - Loader-supplied settings.
 * @returns complete limits shared by tools and the worker.
 */
export function resolveDesktopConfig(config: Partial<DesktopConfig>): DesktopConfig {
  const resolved = desktopConfig(config)
  if (resolved.executable.trim().length === 0 || resolved.executable.includes('\0')) {
    throw new Error('windows-desktop: executable must be a non-empty executable name or absolute path')
  }
  for (const [key, value] of Object.entries(resolved)) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      throw new Error(`windows-desktop: ${key} must be a safe integer`)
    }
  }
  return resolved
}
