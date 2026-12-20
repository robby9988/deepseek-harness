/** Bounded JSON requests and responses shared by the PowerShell relay and Host gateway. @module */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

/** Correlation only; a request id never grants access to an Agent or tool. */
export type GatewayRequestId = Branded<'McpPwshRequestId'>

/** Explicit resource operations map to three fixed, normally registered Harness tools. */
export type GatewayResourceRequest =
  | { id: GatewayRequestId; method: 'resource_list' | 'resource_templates'; params: { server: string; cursor?: string } }
  | { id: GatewayRequestId; method: 'resource_read'; params: { server: string; uri: string } }

/** Requests contain metadata selectors or JSON arguments, never caller identity or credentials. */
export type GatewayRequest =
  | { id: GatewayRequestId; method: 'servers' | 'resource_servers'; params: Record<string, never> }
  | { id: GatewayRequestId; method: 'search'; params: { server: string; query?: string; cursor?: string } }
  | { id: GatewayRequestId; method: 'schema'; params: { server: string; name: string } }
  | { id: GatewayRequestId; method: 'invoke'; params: { server: string; name: string; argumentsJson: string } }
  | GatewayResourceRequest

/** A failed request preserves structured error identity without exporting a stack or cause. */
export interface GatewayError {
  name: string
  code: string
  message: string
}

/** One complete correlated response; schema values are JSON strings read verbatim by the Provider. */
export type GatewayResponse =
  | { id: GatewayRequestId; ok: true; value: JsonValue }
  | { id: GatewayRequestId; ok: false; error: GatewayError }

/** Failures owned by request validation, lease admission, and result delivery. */
export type McpPwshProtocolErrorCode =
  | 'MCP_PWSH_PROTOCOL_ERROR'
  | 'MCP_PWSH_INVALID_ARGS'
  | 'MCP_PWSH_LEASE_CLOSED'
  | 'MCP_PWSH_BUSY'
  | 'MCP_PWSH_CALL_LIMIT'
  | 'MCP_PWSH_OUTPUT_LIMIT'
  | 'MCP_PWSH_TOOL_UNAVAILABLE'
  | 'MCP_PWSH_TOOL_FAILED'
  | 'MCP_PWSH_APPROVAL_UNAVAILABLE'
  | 'MCP_PWSH_APPROVAL_REJECTED'
  | 'MCP_PWSH_APPROVAL_CANCELLED'
  | 'MCP_PWSH_INTERNAL_ERROR'

/** A rejected bridge operation; output-limit and dispatched cancellation do not imply rollback. */
export class McpPwshProtocolError extends HarnessError {
  override readonly code: McpPwshProtocolErrorCode

  constructor(message: string, code: McpPwshProtocolErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

function invalid(message: string): never {
  throw new McpPwshProtocolError(message, 'MCP_PWSH_INVALID_ARGS')
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('Expected a JSON object.')
  return value as Record<string, unknown>
}

function fields(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid('The request contains unsupported fields.')
}

function stringField(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.includes('\0')) {
    invalid('Expected a nonempty string without NUL, except that a search query may be empty.')
  }
  return value
}

/**
 * Recover the only Shell-provided correlation field. Invalid ids require closing the connection.
 * @param input - decoded untrusted request.
 * @returns a validated ASCII request id of at most 64 characters.
 * @throws McpPwshProtocolError when no safe response can be correlated.
 */
export function gatewayRequestId(input: unknown): GatewayRequestId {
  if (typeof input !== 'object' || input === null || Array.isArray(input)
    || !Object.hasOwn(input, 'id') || !('id' in input) || typeof input.id !== 'string'
    || input.id.length === 0 || input.id.length > 64 || /[^A-Za-z0-9_-]/u.test(input.id)) {
    throw new McpPwshProtocolError('The request id must contain 1 to 64 ASCII letters, digits, underscores, or hyphens.', 'MCP_PWSH_PROTOCOL_ERROR')
  }
  return brandString<GatewayRequestId>(input.id)
}

/**
 * Validate the complete request, including its serialized UTF-8 bytes and trailing LF.
 * @param input - decoded request from the authenticated relay.
 * @param maxRequestBytes - maximum bytes of one complete inner protocol frame.
 * @returns detached method-specific parameters with no caller-supplied authority.
 * @throws McpPwshProtocolError for unsupported fields, methods, JSON values, or budgets.
 */
export function parseGatewayRequest(input: unknown, maxRequestBytes: number): GatewayRequest {
  let detached: unknown
  try {
    detached = snapshotJsonValue(input)
    if (detached === undefined || Buffer.byteLength(JSON.stringify(detached), 'utf8') + 1 > maxRequestBytes) {
      invalid('The complete request exceeds maxRequestBytes or is not lossless JSON.')
    }
  } catch (error: unknown) {
    if (error instanceof McpPwshProtocolError) throw error
    throw new McpPwshProtocolError('The request must be bounded lossless JSON.', 'MCP_PWSH_INVALID_ARGS', { cause: error })
  }
  const value = record(detached)
  const id = gatewayRequestId(value)
  fields(value, ['id', 'method', 'params'])
  const params = record(value.params)
  switch (value.method) {
    case 'servers':
    case 'resource_servers':
      fields(params, [])
      return { id, method: value.method, params: {} }
    case 'search':
      fields(params, ['server', 'query', 'cursor'])
      return { id, method: 'search', params: {
        server: stringField(params.server),
        ...params.query === undefined ? {} : { query: stringField(params.query, true) },
        ...params.cursor === undefined ? {} : { cursor: stringField(params.cursor) },
      } }
    case 'schema':
      fields(params, ['server', 'name'])
      return { id, method: 'schema', params: { server: stringField(params.server), name: stringField(params.name) } }
    case 'invoke':
      fields(params, ['server', 'name', 'argumentsJson'])
      return { id, method: 'invoke', params: {
        server: stringField(params.server), name: stringField(params.name), argumentsJson: stringField(params.argumentsJson),
      } }
    case 'resource_list':
    case 'resource_templates':
      fields(params, ['server', 'cursor'])
      return { id, method: value.method, params: {
        server: stringField(params.server),
        ...params.cursor === undefined ? {} : { cursor: stringField(params.cursor) },
      } }
    case 'resource_read':
      fields(params, ['server', 'uri'])
      return { id, method: 'resource_read', params: { server: stringField(params.server), uri: stringField(params.uri) } }
    default:
      return invalid('Unknown MCP PowerShell request method.')
  }
}

/**
 * Parse invocation arguments only on the Host, preserving JSON strings such as ISO dates.
 * @param source - JSON text from an already bounded invocation request.
 * @returns a detached finite JSON object suitable for the normal tool pipeline.
 * @throws McpPwshProtocolError for malformed JSON, nonobject arguments, or nonfinite values.
 */
export function parseGatewayArguments(source: string): Record<string, JsonValue> {
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error: unknown) {
    throw new McpPwshProtocolError('argumentsJson must be valid JSON object text.', 'MCP_PWSH_INVALID_ARGS', { cause: error })
  }
  const value = record(parsed)
  const detached = snapshotJsonValue(value)
  if (detached === undefined) invalid('argumentsJson must contain only finite JSON values.')
  return detached as Record<string, JsonValue>
}

/**
 * Bound the full emitted response, including metadata, escaping, UTF-8, and LF.
 * @param response - complete result or structured failure.
 * @param maxResponseBytes - maximum bytes of the inner response frame.
 * @returns the response, or an explicit output-limit failure without replaying the operation.
 * @throws McpPwshProtocolError if even the fixed failure cannot fit; the relay must close.
 */
export function boundGatewayResponse(response: GatewayResponse, maxResponseBytes: number): GatewayResponse {
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') + 1 <= maxResponseBytes) return response
  const failure: GatewayResponse = {
    id: response.id, ok: false,
    error: {
      name: 'McpPwshProtocolError', code: 'MCP_PWSH_OUTPUT_LIMIT',
      message: 'The response exceeds maxResponseBytes. A tool may have completed; inspect current state before retrying.',
    },
  }
  if (Buffer.byteLength(JSON.stringify(failure), 'utf8') + 1 > maxResponseBytes) {
    throw new McpPwshProtocolError('The response budget cannot hold a failure frame; close this connection.', 'MCP_PWSH_OUTPUT_LIMIT')
  }
  return failure
}

/**
 * Preserve owned errors and redact unexpected Host exceptions at the process boundary.
 * @param id - validated request correlation.
 * @param error - request failure; a HarnessError keeps its name, code, and diagnostic.
 * @param maxResponseBytes - complete response-frame byte budget.
 * @returns a bounded failure response with no stack, cause, or arbitrary thrown value.
 */
export function gatewayFailure(id: GatewayRequestId, error: unknown, maxResponseBytes: number): GatewayResponse {
  const failure = error instanceof HarnessError ? error : new McpPwshProtocolError(
    'The MCP PowerShell request failed. Inspect the current tool state before retrying.', 'MCP_PWSH_INTERNAL_ERROR',
  )
  return boundGatewayResponse({
    id, ok: false, error: { name: failure.name, code: failure.code, message: failure.message },
  }, maxResponseBytes)
}
