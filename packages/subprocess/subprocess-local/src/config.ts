/** Provider-owned Windows containment requirements and Job quotas. */

import z from '@deepseek-ai/schemastery'
import type { WindowsJobLimits } from '@deepseek-ai/dsh-win32-process'
import { parseWindowsJobLimits } from './runner-protocol.ts'

/** Optional host-wide Windows Job settings; omission preserves kill-on-close without quotas. */
export interface Config {
  /** Reject Windows launches when the native Job owner is unavailable. */
  windowsJobRequired?: boolean
  /** Native Job-wide limits, shared by ordinary commands and terminal relays. */
  windowsJobLimits?: WindowsJobLimits
  /** Absolute allocation deadline for the private Windows terminal relay. */
  windowsTerminalStartupMs?: number
}

/** Validated settings applied before any Windows process is admitted. */
export interface ResolvedConfig {
  windowsJobRequired: boolean
  windowsJobLimits: WindowsJobLimits | undefined
  windowsTerminalStartupMs: number
}

/** Cordis settings exposed by the local subprocess provider. */
export const Config: z<Config> = z.object({
  windowsJobRequired: z.boolean().default(false),
  windowsJobLimits: z.object({
    activeProcessLimit: z.number().required(false),
    jobMemoryLimitBytes: z.number().required(false),
    cpuRate: z.number().required(false),
  }).required(false),
  windowsTerminalStartupMs: z.number().default(10_000),
})

/**
 * Resolve optional quotas and fail before a malformed configuration can spawn children.
 * @param config - Loader configuration.
 * @returns complete provider settings.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  const timeout = config.windowsTerminalStartupMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    throw new Error('windowsTerminalStartupMs must be a positive safe timer duration')
  }
  const limits = config.windowsJobLimits === undefined ? undefined : parseWindowsJobLimits(config.windowsJobLimits)
  return {
    windowsJobRequired: config.windowsJobRequired === true || (limits !== undefined && Object.keys(limits).length > 0),
    windowsJobLimits: limits,
    windowsTerminalStartupMs: timeout,
  }
}
