/**
 * Typed error class and stable failure codes for persistent memory operations.
 *
 * @module @deepseek-ai/dsh-memory/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable machine-routable error codes produced by memory services and helpers. */
export type MemoryErrorCode =
  | 'MEMORY_NOT_FOUND'
  | 'MEMORY_INVALID_INPUT'
  | 'MEMORY_NOISE_REJECTED'
  | 'MEMORY_STORAGE_ERROR'
  | 'MEMORY_INVALID_CONFIG'

/** Structured error raised by persistent memory providers and validation helpers. */
export class MemoryError extends HarnessError {
  /** Machine-routable failure class. */
  override readonly code: MemoryErrorCode

  /**
   * Create a typed memory error.
   * @param message - human-readable diagnostic message.
   * @param code - stable failure code.
   * @param options - optional chained error cause.
   */
  constructor(message: string, code: MemoryErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
