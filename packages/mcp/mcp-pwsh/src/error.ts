/** Failures owned by the local PowerShell transport and initialization. @module */
import { HarnessError } from '@deepseek-ai/dsh-error'

/** A failed local pipe or relay; pending calls may require audit before retry. */
export class McpPwshTransportError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'MCP_PWSH_TRANSPORT_ERROR', options)
  }
}

/** The selected PowerShell environment cannot host the optional provider. */
export class McpPwshUnavailableError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'MCP_PWSH_UNAVAILABLE', options)
  }
}
