import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable configuration, capability, and native projection failures. */
export type ProjfsErrorCode = 'PROJFS_CONFIGURATION' | 'PROJFS_UNAVAILABLE' | 'PROJFS_NATIVE_FAILURE'

/** Failure from an explicitly enabled resource projection; preserves its native cause. */
export class ProjfsError extends HarnessError {
  override readonly code: ProjfsErrorCode

  constructor(message: string, code: ProjfsErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'ProjfsError'
    this.code = code
  }
}
