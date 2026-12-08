/** Revocable, bounded Host gateway for exactly one admitted persistent PowerShell command. @module */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-mcp-resources'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { ToolContextUnavailableError, type ToolExecutionResult, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { McpPwshExecution } from './execution.ts'
import {
  boundGatewayResponse, gatewayFailure, gatewayRequestId, McpPwshProtocolError, parseGatewayArguments, parseGatewayRequest,
  type GatewayRequest, type GatewayRequestId, type GatewayResponse,
} from './protocol.ts'

/** Resolved deployment budgets; the adapter supplies the command and plugin lifetime signal. */
export interface McpPwshGatewayOptions {
  /** Exact host-configured server/raw names; upstream read-only hints never grant authorization. */
  trustedReadOnlyTools?: Readonly<Record<string, readonly string[]>>
  signal: AbortSignal
  maxRequestBytes: number
  maxResponseBytes: number
  /** Counts every correlated request, including discovery, invalid parameters, and busy refusals. */
  maxCalls: number
  /** Complete lease lifetime, including metadata lookup, policy, approval, and nested execution. */
  timeoutMs: number
}

/** The relay receives only this revocable request capability, never Agent or approval objects. */
export interface McpPwshGateway {
  /**
   * Process one authenticated frame; concurrent requests fail busy without queuing.
   * @param input - untrusted request decoded by the strict UTF-8 relay.
   * @returns a correlated response; an invalid id or unrepresentable response rejects and revokes the lease.
   */
  request(input: unknown): Promise<GatewayResponse>
  /**
   * Revoke immediately, cancel policy/approval/body work, and await nested audit settlement.
   * @param reason - optional owner cancellation cause; omitted uses a structured lease-closed reason.
   * @returns once every accepted call and its dependency scope have drained; repeated calls share settlement.
   */
  close(reason?: unknown): Promise<void>
}

/** Deliver canonical nested values and preserve cancellation's uncertain remote effects. */
function invocationResponse(id: GatewayRequestId, result: ToolExecutionResult, maxBytes: number): GatewayResponse {
  if (result.isError) {
    return boundGatewayResponse({ id, ok: false, error: {
      name: result.error.info?.name ?? 'McpPwshProtocolError',
      code: result.error.info?.code ?? 'MCP_PWSH_TOOL_FAILED',
      message: result.error.message + (result.error.info?.code === 'ABORTED'
        ? ' The remote operation may have completed; inspect current state before retrying.' : ''),
    } }, maxBytes)
  }
  return boundGatewayResponse({ id, ok: true, value: result.value }, maxBytes)
}

/**
 * Bind a short-lived gateway to the Host's actual outer call and model-step admission.
 * @param ctx - adapter context carrying tools and the scoped MCP directory.
 * @param exec - real outer tool execution; the Shell never supplies these fields.
 * @param options - complete-frame, call-count, timeout, and owner cancellation budgets.
 * @returns the serialized request capability and its cancel-and-drain operation.
 * @throws ToolContextUnavailableError for a missing directory, Agent, or model step.
 */
export function createMcpPwshGateway(ctx: Context, exec: ToolRunContext, options: McpPwshGatewayOptions): McpPwshGateway {
  const directory = ctx.get('mcpToolDirectory')
  if (directory === undefined) throw new ToolContextUnavailableError('PowerShell MCP discovery requires the MCP tool directory service.')
  const lifetime = new AbortController()
  const lease = deadline(AbortSignal.any([exec.signal, options.signal, lifetime.signal]), options.timeoutMs, 'MCP_PWSH_LEASE_EXPIRED')
  let execution: McpPwshExecution
  try {
    execution = new McpPwshExecution(ctx, exec, directory, lease.signal, options.trustedReadOnlyTools ?? {})
  } catch (error: unknown) {
    lease[Symbol.dispose]()
    throw error
  }
  let attempts = 0
  const seen = new Set<string>()
  let pending: Promise<GatewayResponse> | undefined
  let closing: Promise<void> | undefined
  const closed = () => new McpPwshProtocolError(
    'The PowerShell MCP lease has ended. Inspect any previously dispatched tool before retrying.', 'MCP_PWSH_LEASE_CLOSED',
  )
  const assertActive = (): void => { if (lease.signal.aborted) throw closed() }

  const dispatch = async (request: GatewayRequest, attempt: number): Promise<GatewayResponse> => {
    assertActive()
    let value: JsonValue
    switch (request.method) {
      case 'servers':
        value = { servers: directory.servers(execution.agent).map(server => ({ ...server })) }
        break
      case 'resource_servers':
        value = { servers: (ctx.get('mcpResources')?.servers(execution.agent) ?? []).map(name => ({ name })) }
        break
      case 'search': {
        const { server, ...search } = request.params
        value = { ...directory.search(execution.agent, server, search) }
        break
      }
      case 'schema':
        value = JSON.stringify(directory.schema(execution.agent, request.params.server, request.params.name))
        break
      case 'invoke':
        return invocationResponse(request.id,
          await execution.invoke(request.params.server, request.params.name, parseGatewayArguments(request.params.argumentsJson), attempt),
          options.maxResponseBytes)
      case 'resource_list':
      case 'resource_templates':
      case 'resource_read':
        return invocationResponse(request.id, await execution.resource(request, attempt), options.maxResponseBytes)
      /* v8 ignore next -- parser returns only the closed GatewayRequest method union. */
      default: return assertNever(request)
    }
    return boundGatewayResponse({ id: request.id, ok: true, value }, options.maxResponseBytes)
  }

  return {
    async request(input): Promise<GatewayResponse> {
      let id
      try {
        id = gatewayRequestId(input)
      } catch (error: unknown) {
        lifetime.abort(error)
        throw error
      }
      try {
        assertActive()
        const attempt = ++attempts
        if (attempt > options.maxCalls) {
          const error = new McpPwshProtocolError('The PowerShell MCP request allowance is exhausted; start a new model step.', 'MCP_PWSH_CALL_LIMIT')
          lifetime.abort(error)
          throw error
        }
        if (seen.has(id)) {
          const error = new McpPwshProtocolError('A request id was reused in this PowerShell MCP lease; the lease is revoked.', 'MCP_PWSH_PROTOCOL_ERROR')
          lifetime.abort(error)
          throw error
        }
        seen.add(id)
        if (pending !== undefined) throw new McpPwshProtocolError('Another MCP PowerShell request is still running; wait for it to settle.', 'MCP_PWSH_BUSY')
        const request = parseGatewayRequest(input, options.maxRequestBytes)
        const task = dispatch(request, attempt)
        pending = task
        try {
          return await task
        } finally {
          pending = undefined
        }
      } catch (error: unknown) {
        try {
          return gatewayFailure(id, error, options.maxResponseBytes)
        } catch (deliveryError: unknown) {
          lifetime.abort(deliveryError)
          throw deliveryError
        }
      }
    },
    close(reason): Promise<void> {
      if (closing !== undefined) return closing
      lifetime.abort(reason ?? closed())
      lease[Symbol.dispose]()
      closing = (async () => {
        if (pending !== undefined) await Promise.allSettled([pending])
        await execution.close()
      })()
      return closing
    },
  }
}
