/** Provider-owned containment and spill settings. */

import z from '@deepseek-ai/schemastery'
import type { WindowsJobLimits } from '@deepseek-ai/dsh-win32-process'
import { parseWindowsJobLimits } from './runner-protocol.ts'

const DEFAULT_ASYNC_SPILL_BUFFER_BYTES = 65_536

/** Local spill and Windows Job configuration. Job quotas are optional. */
export interface Config {
  /** Reject Windows launches when the native Job owner is unavailable. */
  windowsJobRequired?: boolean
  /** Native Job-wide limits, shared by ordinary commands and terminal relays. */
  windowsJobLimits?: WindowsJobLimits
  /** Absolute allocation deadline for the private Windows terminal relay. */
  windowsTerminalStartupMs?: number
  /** Use asynchronous writes for ordinary collect-mode streams with spill. Defaults to false. */
  asyncSpill?: boolean
  /**
   * Maximum bytes pulled and written per asynchronous spill step. Defaults to 65,536.
   * Buffers owned by the source stream or native transport have their own limits.
   */
  asyncSpillBufferBytes?: number
}

/** Validated settings applied before any local process is admitted. */
export interface ResolvedConfig {
  windowsJobRequired: boolean
  windowsJobLimits: WindowsJobLimits | undefined
  windowsTerminalStartupMs: number
  asyncSpill: boolean
  asyncSpillBufferBytes: number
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
  asyncSpill: z.boolean().default(false),
  asyncSpillBufferBytes: z.number().min(1).max(Number.MAX_SAFE_INTEGER).step(1).default(DEFAULT_ASYNC_SPILL_BUFFER_BYTES),
})

/**
 * Resolve local provider settings and reject invalid limits before spawning.
 * @param config - Loader configuration.
 * @returns complete provider settings.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  const timeout = config.windowsTerminalStartupMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    throw new Error('windowsTerminalStartupMs must be a positive safe timer duration')
  }
  const asyncSpillBufferBytes = config.asyncSpillBufferBytes ?? DEFAULT_ASYNC_SPILL_BUFFER_BYTES
  if (!Number.isSafeInteger(asyncSpillBufferBytes) || asyncSpillBufferBytes <= 0) {
    throw new Error('asyncSpillBufferBytes must be a positive safe integer')
  }
  const limits = config.windowsJobLimits === undefined ? undefined : parseWindowsJobLimits(config.windowsJobLimits)
  return {
    windowsJobRequired: config.windowsJobRequired === true || (limits !== undefined && Object.keys(limits).length > 0),
    windowsJobLimits: limits,
    windowsTerminalStartupMs: timeout,
    asyncSpill: config.asyncSpill ?? false,
    asyncSpillBufferBytes,
  }
}
