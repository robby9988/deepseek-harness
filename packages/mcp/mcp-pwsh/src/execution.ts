/** Agent-bound nested MCP execution through the existing policy, approval, and audit stages. @module */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { McpToolDirectory } from '@deepseek-ai/dsh-mcp-client'
import type McpResourceRuntime from '@deepseek-ai/dsh-mcp-resources'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { PtcDispatchLog } from '@deepseek-ai/dsh-tool-registry-ptc'
import { projectToolSchema, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionFailure, ToolExecutionResult, ToolRunContext, ToolStep } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, toolErrorMessage } from '@deepseek-ai/dsh-tools/pipeline'
import type ApprovalService from '@deepseek-ai/dsh-user-approval'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { McpPwshProtocolError, type GatewayResourceRequest } from './protocol.ts'

interface ApprovalGeneration {
  service: ApprovalService
  signal: AbortSignal
}

interface ResourceGeneration {
  service: McpResourceRuntime
  signal: AbortSignal
}

/** A pipeline result for bridge-owned approval or lifecycle failures, before any remote body begins. */
function failureResult(error: unknown): ToolExecutionFailure {
  const failure = error instanceof HarnessError ? error : new McpPwshProtocolError(
    'MCP tool approval failed; no remote tool was dispatched.', 'MCP_PWSH_APPROVAL_UNAVAILABLE', { cause: error },
  )
  return {
    isError: true,
    error: { message: failure.message, info: { name: failure.name, code: failure.code } },
    content: [{ type: 'text', text: `Error: ${failure.message}` }],
  }
}

/**
 * One outer command's nested dispatcher. The owner serializes invokes, aborts its
 * lease, and drains each returned promise before closing this dependency scope.
 */
export class McpPwshExecution {
  /** Exact Host-owned caller inherited from the outer PowerShell invocation. */
  readonly agent: Agent
  private readonly toolStep: ToolStep
  private readonly approvalFiber: Fiber
  private readonly resourceFiber: Fiber
  private readonly ready: Promise<void>
  private approvalGeneration: ApprovalGeneration | undefined
  private resourceGeneration: ResourceGeneration | undefined
  private readonly tools
  private readonly logger

  constructor(
    private readonly ctx: Context,
    private readonly outer: ToolRunContext,
    private readonly directory: McpToolDirectory,
    private readonly signal: AbortSignal,
    private readonly trustedReadOnlyTools: Readonly<Record<string, readonly string[]>> = {},
  ) {
    const { agent, toolStep } = outer
    if (agent === undefined || toolStep === undefined || toolStep.agent !== agent) {
      throw new ToolContextUnavailableError('MCP PowerShell discovery requires the calling Agent and its admitted model step.')
    }
    this.agent = agent
    this.toolStep = toolStep
    this.tools = ctx.tools
    this.logger = ctx.logger
    const fiber = ctx.inject(['approval'], (scope) => {
      const generation = new AbortController()
      this.approvalGeneration = { service: scope.approval, signal: generation.signal }
      return () => {
        this.approvalGeneration = undefined
        generation.abort(new McpPwshProtocolError(
          'The approval service was unloaded. Request approval again before retrying the MCP tool.',
          'MCP_PWSH_APPROVAL_UNAVAILABLE',
        ))
      }
    })
    this.approvalFiber = fiber
    this.resourceFiber = ctx.inject(['mcpResources'], (scope) => {
      const generation = new AbortController()
      this.resourceGeneration = { service: scope.mcpResources, signal: generation.signal }
      return () => {
        this.resourceGeneration = undefined
        generation.abort(new McpPwshProtocolError('The MCP resource service was unloaded; inspect any prior operation before retrying.', 'MCP_PWSH_TOOL_UNAVAILABLE'))
      }
    })
    this.ready = Promise.all([fiber, this.resourceFiber.await()]).then(() => {})
  }

  /**
   * Run one loaded, step-admitted definition; unlisted operations need independent one-shot approval.
   * @param server - configured server selected through the Agent's directory.
   * @param rawName - exact upstream tool name, never a callable Host method.
   * @param args - validated JSON argument object, detached from the wire request.
   * @param attempt - Host-assigned request ordinal used only for nested audit identity.
   * @returns the canonical completed pipeline result after durable nested audit settlement.
   * @throws before entry when the directory or the current model step does not admit this exact definition.
   */
  async invoke(server: string, rawName: string, args: Record<string, JsonValue>, attempt: number): Promise<ToolExecutionResult> {
    this.assertActive()
    const name = this.directory.loadedToolName(this.agent, server, rawName)
    if (name === undefined) {
      throw new McpPwshProtocolError(
        'This MCP tool is not loaded in the current model step. Use the server load_tools entry, then call it in the next step.',
        'MCP_PWSH_TOOL_UNAVAILABLE',
      )
    }
    const reviewed = Object.hasOwn(this.trustedReadOnlyTools, server) ? this.trustedReadOnlyTools[server] : undefined
    const requireApproval = reviewed === undefined || !reviewed.includes(rawName)
    return this.run(
      name, args, attempt, () => this.directory.loadedToolName(this.agent, server, rawName) === name, undefined, requireApproval,
    )
  }

  /**
   * Dispatch an explicit resource operation through its fixed public tool name.
   * @param request - validated server, opaque cursor, or opaque URI; never a Host tool name.
   * @param attempt - Host-assigned ordinal for nested audit identity.
   * @returns the completed ordinary resource-tool pipeline result.
   */
  async resource(request: GatewayResourceRequest, attempt: number): Promise<ToolExecutionResult> {
    await this.ready
    this.assertActive()
    const resources = this.resourceGeneration
    if (resources === undefined) {
      throw new McpPwshProtocolError('MCP resource tools are unavailable in this command.', 'MCP_PWSH_TOOL_UNAVAILABLE')
    }
    const name = {
      resource_list: 'list_mcp_resources',
      resource_templates: 'list_mcp_resource_templates',
      resource_read: 'read_mcp_resource',
    }[request.method]
    return this.run(name, { ...request.params }, attempt,
      () => !resources.signal.aborted && resources.service.servers(this.agent).includes(request.params.server), resources.signal)
  }

  private async run(
    name: string, args: Record<string, JsonValue>, attempt: number, available: () => boolean,
    dependencySignal?: AbortSignal, requireApproval = true,
  ): Promise<ToolExecutionResult> {
    await this.ready
    this.assertActive()
    const definition = this.tools.get(name, this.agent)
    if (definition === undefined || !this.toolStep.declares(definition) || !available()) {
      throw new McpPwshProtocolError('This MCP operation is unavailable in the current model step. Discover or load it before the next step.', 'MCP_PWSH_TOOL_UNAVAILABLE')
    }
    const generation = requireApproval ? this.approvalGeneration : undefined
    const signal = AbortSignal.any([
      this.signal, ...generation === undefined ? [] : [generation.signal], ...dependencySignal === undefined ? [] : [dependencySignal],
    ])
    const pipeline = new ToolExecutionPipeline(this.ctx, {
      get: (called, agent, step) => called === name && agent === this.agent && step === this.toolStep
        && available()
        && this.tools.get(name, this.agent) === definition && this.toolStep.declares(definition) ? definition : undefined,
    })
    const subCallId = brandString<ToolCallId>(`${this.outer.callId}:mcp-pwsh:${attempt}`)
    const identity = { rootCallId: this.outer.rootCallId, parentCallId: this.outer.callId, subCallId, name, arguments: args }
    this.agent.session.append('tool/ptc-dispatch-start', identity)
    const prepared = await pipeline.prepare({
      callId: subCallId, rootCallId: this.outer.rootCallId, name,
      schema: projectToolSchema(definition, false), arguments: args,
      agent: this.agent, toolStep: this.toolStep, parent: this.outer.token, signal,
    })
    const outcome = prepared.kind !== 'dispatch' ? prepared : await (async () => {
      try {
        if (requireApproval) await this.approve(generation, prepared.exec, signal)
        // Approval can outlive a policy update; guards are checked again before any body begins.
        const denial = this.tools.checkGuards(prepared.exec)
        if (denial !== undefined) {
          return { kind: 'post-result' as const, result: {
            isError: true as const,
            error: { message: denial.reason, ...denial.info === undefined ? {} : { info: denial.info } },
            content: [{ type: 'text' as const, text: `Error: ${denial.reason}` }],
          } }
        }
      } catch (error: unknown) {
        return { kind: 'post-result' as const, result: failureResult(error) }
      }
      return pipeline.dispatch(prepared.exec)
    })()
    const result = await pipeline.complete(prepared.exec, outcome)
    const content = await this.dispatchLog({
      exec: this.outer, agent: this.agent, subCallId, name, isError: result.isError, content: result.content,
    })
    this.agent.session.append('tool/ptc-dispatch', {
      ...identity, isError: result.isError, content,
      ...result.error?.info === undefined ? {} : { error: result.error.info },
      ...result.meta === undefined ? {} : { meta: result.meta },
    })
    for (const context of result.additionalContexts ?? []) this.outer.deferContext(context)
    if (result.concludesTurn) this.outer.concludeTurn()
    return result
  }

  /**
   * Release approval-generation listeners after the owner has drained every invoke.
   * @returns when the dependency scope and its pending lifecycle work are disposed.
   */
  async close(): Promise<void> {
    await Promise.all([this.approvalFiber.dispose(), this.resourceFiber.dispose()])
  }

  private assertActive(): void {
    if (this.signal.aborted) {
      throw new McpPwshProtocolError('The PowerShell MCP lease has ended. Do not retry a prior tool without inspecting its current state.', 'MCP_PWSH_LEASE_CLOSED')
    }
  }

  private async approve(generation: ApprovalGeneration | undefined, exec: ToolRunContext, signal: AbortSignal): Promise<void> {
    this.assertActive()
    if (generation === undefined) {
      throw new McpPwshProtocolError('MCP tools called from PowerShell require an available approval service.', 'MCP_PWSH_APPROVAL_UNAVAILABLE')
    }
    signal.throwIfAborted()
    const outcome = await generation.service.request({
      agent: this.agent, toolName: exec.name, callId: exec.callId, signal,
      reason: 'Allow this MCP tool call from PowerShell? Its effects are not assumed to be read-only.',
    })
    this.assertActive()
    signal.throwIfAborted()
    switch (outcome) {
      case 'allowed-once': return
      case 'rejected':
        throw new McpPwshProtocolError('The user rejected this MCP tool call.', 'MCP_PWSH_APPROVAL_REJECTED')
      case 'cancelled':
        throw new McpPwshProtocolError('Approval for this MCP tool call was cancelled.', 'MCP_PWSH_APPROVAL_CANCELLED')
      case 'unavailable':
        throw new McpPwshProtocolError('No approval channel is available for this MCP tool call.', 'MCP_PWSH_APPROVAL_UNAVAILABLE')
      /* v8 ignore next -- ApprovalService returns the closed ApprovalOutcome union. */
      default: return assertNever(outcome)
    }
  }

  private async dispatchLog(dispatch: PtcDispatchLog): Promise<ContentBlock[]> {
    try {
      return await this.ctx.waterfall(scopeTarget(this.tools, this.agent), 'tools/ptc-dispatch-log', dispatch,
        () => Promise.resolve(dispatch.content))
    } catch (error: unknown) {
      this.logger.warn(`MCP PowerShell dispatch log projection failed: ${toolErrorMessage(error)}; logging the settled content`)
      return dispatch.content
    }
  }
}
