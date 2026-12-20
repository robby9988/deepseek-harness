/** Typed failures retained in desktop tool results. */
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Failure classes understood by desktop callers and transcript readers. */
export type WindowsDesktopErrorCode =
  | 'WINDOWS_DESKTOP_UNAVAILABLE'
  | 'WINDOWS_DESKTOP_NOT_RUNNING'
  | 'WINDOWS_DESKTOP_STALE_DOCUMENT'
  | 'WINDOWS_DESKTOP_STALE_ELEMENT'
  | 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'
  | 'WINDOWS_DESKTOP_ACCESS_DENIED'
  | 'WINDOWS_DESKTOP_OPERATION_FAILED'
  | 'WINDOWS_DESKTOP_INVALID_ARGS'
  | 'WINDOWS_DESKTOP_OUTPUT_LIMIT'
  | 'WINDOWS_DESKTOP_PROTOCOL_ERROR'
  | 'WINDOWS_DESKTOP_TIMEOUT'
  | 'WINDOWS_DESKTOP_OUTCOME_UNKNOWN'
  | 'WINDOWS_DESKTOP_CLEANUP_FAILED'
  | 'WINDOWS_DESKTOP_DISPOSED'
  | 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE'
  | 'WINDOWS_DESKTOP_APPROVAL_REJECTED'
  | 'WINDOWS_DESKTOP_APPROVAL_CANCELLED'

/** A desktop operation failed; unknown mutation outcomes must be inspected before retry. */
export class WindowsDesktopError extends HarnessError {
  constructor(message: string, override readonly code: WindowsDesktopErrorCode, options?: ErrorOptions) {
    super(message, code, options)
  }
}
