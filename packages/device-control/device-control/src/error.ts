/** Typed failures raised by the device-control gateway and its providers. */
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Failure classes understood by tool consumers and transcript readers. */
export type DeviceControlErrorCode =
  | 'DEVICE_UNAVAILABLE'
  | 'DEVICE_TARGET_UNAVAILABLE'
  | 'DEVICE_STALE_SNAPSHOT'
  | 'DEVICE_SUPERSEDED_EPOCH'
  | 'DEVICE_UNSUPPORTED_ACTION'
  | 'DEVICE_INVALID_ARGS'
  | 'DEVICE_PRIVACY_BLOCKED'
  | 'DEVICE_TOCTOU_RETRY_REQUIRED'
  | 'DEVICE_UIPI_BLOCKED'
  | 'DEVICE_INTERRUPTED_BY_USER'
  | 'DEVICE_APPROVAL_UNAVAILABLE'
  | 'DEVICE_APPROVAL_REJECTED'
  | 'DEVICE_APPROVAL_CANCELLED'
  | 'DEVICE_OUTPUT_LIMIT'
  | 'DEVICE_TIMEOUT'
  | 'DEVICE_PROTOCOL_ERROR'
  | 'DEVICE_OPERATION_FAILED'
  | 'DEVICE_OUTCOME_UNKNOWN'
  | 'DEVICE_CLEANUP_FAILED'
  | 'DEVICE_DISPOSED'

/**
 * A device-control operation failed. `DEVICE_OUTCOME_UNKNOWN` means a dispatched
 * write may have taken effect and must be inspected before any retry.
 */
export class DeviceControlError extends HarnessError {
  constructor(message: string, override readonly code: DeviceControlErrorCode, options?: ErrorOptions) {
    super(message, code, options)
  }
}
