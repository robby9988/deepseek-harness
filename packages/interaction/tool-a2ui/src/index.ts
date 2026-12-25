/**
 * Model-facing Consumer of the `ctx.a2ui` capability seam: `render_ui` renders
 * one surface and can wait in the foreground for the user's action, `update_ui`
 * edits or closes a surface the Session already retains.
 *
 * @module @deepseek-ai/dsh-tool-a2ui
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { A2UIError } from '@deepseek-ai/dsh-a2ui'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  defineTool,
  ToolArgsError,
  ToolContextUnavailableError,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import type {
  A2UIPlacement,
  A2UISurfaceCompileInput,
  A2UISurfaceId,
  A2UISurfaceUpdateInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import { readComponents, readDataPatches, readTree } from './model-input.ts'

/** Cordis row selecting the foreground-wait bound and the placement a call gets without one. */
export interface Config {
  /** Longest wait a `render_ui` call may request, in seconds. Defaults to 300. */
  maxWaitTimeoutSeconds?: number
  /** Placement a `render_ui` call gets when it names none. Defaults to `inline`. */
  defaultPlacement?: A2UIPlacement
}

export const Config: z<Config> = z.object({
  maxWaitTimeoutSeconds: z.number().step(1).min(1).default(300),
  defaultPlacement: z.union(['inline', 'sidebar', 'float']).default('inline'),
})

export const name = 'tool-a2ui'
export const inject = ['tools', 'a2ui']

/** Prompt guidance distinguishing `render_ui` from `ask_user_question`. */
const A2UI_PROMPT_TEXT = 'Use `render_ui` for rich interactive surfaces (calculators, dashboards, tables, charts, live parameter forms, or multi-field workflows). Use `ask_user_question` for short scalar clarification choices.'

/** Order placed right after `TOOL_REPORT` (2900) and before `MCP_SERVERS` (3100). */
const A2UI_PROMPT_ORDER = 2950

/**
 * The live calling agent a surface write needs.
 * @param exec - execution identity of this call.
 * @returns the calling agent.
 * @throws {ToolContextUnavailableError} when the call has no calling agent.
 */
function requireAgent(exec: ToolRunContext): Agent {
  if (exec.agent === undefined) throw new ToolContextUnavailableError('a2ui tools require a live agent')
  return exec.agent
}

/**
 * Turn one rejected surface into the argument failure the model can correct.
 * @param thrown - whatever the surface write threw.
 * @returns a `ToolArgsError` for a rejected surface, otherwise the original failure.
 */
function toToolError(thrown: unknown): unknown {
  return thrown instanceof A2UIError && thrown.code === 'INVALID_SURFACE'
    ? new ToolArgsError(thrown.issues.map(issue => `${issue.path}: ${issue.message}`))
    : thrown
}

/**
 * The `render_ui` tool of one composed context.
 * @param ctx - context whose `ctx.a2ui` renders the surface.
 * @param maxWaitTimeoutSeconds - longest foreground wait a call may request.
 * @param defaultPlacement - placement a call gets when it names none.
 * @returns the registry-ready definition.
 */
export function renderUiTool(ctx: Context, maxWaitTimeoutSeconds: number, defaultPlacement: A2UIPlacement): ToolDefinition {
  return defineTool({
    name: 'render_ui',
    description: 'Render one interactive surface in the conversation for rich UI such as calculators, dashboards, '
      + 'tables, charts, or live parameter forms. Prefer ask_user_question for short scalar clarification choices. '
      + 'Set waitForAction to hold this call until the user triggers an action; otherwise the surface stays active '
      + 'and later actions reach you as user messages.',
    parameters: {
      surfaceId: { type: 'string', required: true, description: 'Session-unique surface id; reuse it to replace the surface.' },
      title: { type: 'string', required: true, description: 'Short human-facing title of the surface.' },
      placement: { type: 'string', description: 'Where the surface renders: inline, sidebar, or float.' },
      catalogId: { type: 'string', description: 'Registered component catalog the types are checked against.' },
      tree: { type: 'object', additionalProperties: true, description: 'Nested component tree of the surface.' },
      root: { type: 'string', description: 'Root component id of a flat component list.' },
      components: {
        type: 'array',
        description: 'Flat component list; requires root.',
        items: { type: 'object', additionalProperties: true },
      },
      dataModel: { type: 'object', additionalProperties: true, description: 'Initial data model every pointer binding reads.' },
      waitForAction: { type: 'boolean', description: 'Hold this call until the user triggers an action.' },
      timeoutSeconds: { type: 'number', description: 'Seconds to wait when waitForAction is set.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          surfaceId: { type: 'string', required: true },
          placement: { type: 'string', required: true },
          componentCount: { type: 'number', required: true },
          action: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.status} ${value.surfaceId}${value.action === undefined ? '' : ` ${JSON.stringify(value.action)}`}`,
      }],
      presentationMeta: (args, value) => ({
        surfaceId: args.surfaceId,
        title: args.title,
        placement: value.placement,
        componentCount: value.componentCount,
      }),
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      if (args.timeoutSeconds !== undefined
        && (!Number.isInteger(args.timeoutSeconds) || args.timeoutSeconds < 1 || args.timeoutSeconds > maxWaitTimeoutSeconds)) {
        throw new ToolArgsError([`timeoutSeconds must be an integer between 1 and ${maxWaitTimeoutSeconds}`])
      }
      const placement = args.placement === undefined ? defaultPlacement : args.placement as A2UIPlacement
      const input: A2UISurfaceCompileInput = {
        surfaceId: args.surfaceId,
        title: args.title,
        placement,
        ...args.catalogId === undefined ? {} : { catalogId: args.catalogId },
        ...args.tree === undefined ? {} : { tree: readTree(args.tree, 'tree') },
        ...args.root === undefined ? {} : { root: args.root },
        ...args.components === undefined ? {} : { components: readComponents(args.components, 'components') },
        ...args.dataModel === undefined ? {} : { dataModel: args.dataModel },
      }
      let surface
      try {
        surface = ctx.a2ui.createSurface(agent, input, {
          callId: exec.callId,
          ...args.waitForAction === true ? { waitForAction: true } : {},
        })
      } catch (thrown) {
        throw toToolError(thrown)
      }
      const componentCount = surface.components.length
      if (args.waitForAction !== true) return { status: 'rendered', surfaceId: args.surfaceId, placement, componentCount }
      const waited = await ctx.a2ui.awaitAction(agent, surface.surfaceId, {
        signal: exec.signal,
        ...args.timeoutSeconds === undefined ? {} : { timeoutMs: args.timeoutSeconds * 1000 },
      })
      if (waited.status === 'pending') return { status: 'pending', surfaceId: args.surfaceId, placement, componentCount }
      const action = waited.action
      return {
        status: 'action',
        surfaceId: args.surfaceId,
        placement,
        componentCount,
        action: {
          surfaceId: action.surfaceId,
          actionName: action.actionName,
          sourceComponentId: action.sourceComponentId,
          ...action.context === undefined ? {} : { context: { ...action.context } },
          ...action.dataPatches === undefined
            ? {}
            : { dataPatches: action.dataPatches.map(patch => ({ ...patch })) },
        },
      }
    },
  })
}

/**
 * The `update_ui` tool of one composed context.
 * @param ctx - context whose `ctx.a2ui` owns the surface.
 * @returns the registry-ready definition.
 */
export function updateUiTool(ctx: Context): ToolDefinition {
  return defineTool({
    name: 'update_ui',
    description: 'Change or close a surface you already rendered. Send at least one change, or close to remove '
      + 'the surface; closing cannot be combined with other changes.',
    parameters: {
      surfaceId: { type: 'string', required: true, description: 'Id of the surface you rendered earlier.' },
      title: { type: 'string', description: 'Replacement title.' },
      placement: { type: 'string', description: 'Replacement placement: inline, sidebar, or float.' },
      tree: { type: 'object', additionalProperties: true, description: 'Replacement nested component tree.' },
      root: { type: 'string', description: 'Replacement root component id of a flat component list.' },
      components: {
        type: 'array',
        description: 'Components upserted by id.',
        items: { type: 'object', additionalProperties: true },
      },
      dataPatches: {
        type: 'array',
        description: 'Data-model pointer writes and removals applied after any replacement.',
        items: { type: 'object', additionalProperties: true },
      },
      replaceDataModel: { type: 'object', additionalProperties: true, description: 'Replacement data model.' },
      close: { type: 'boolean', description: 'Remove the surface instead of changing it.' },
      reason: { type: 'string', description: 'Why the surface closed.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          surfaceId: { type: 'string', required: true },
          revision: { type: 'number' },
          componentCount: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${value.status} ${value.surfaceId}` }],
      presentationMeta: (args, value) => ({
        surfaceId: args.surfaceId,
        title: args.title ?? null,
        placement: args.placement ?? null,
        componentCount: value.componentCount ?? null,
      }),
    },
    execute(args, exec) {
      const agent = requireAgent(exec)
      const surfaceId = brandString<A2UISurfaceId>(args.surfaceId)
      const changes = args.title !== undefined || args.placement !== undefined || args.tree !== undefined
        || args.root !== undefined || args.components !== undefined || args.dataPatches !== undefined
        || args.replaceDataModel !== undefined
      if (args.close === true) {
        if (changes) throw new ToolArgsError(['close cannot be combined with other changes'])
        ctx.a2ui.deleteSurface(agent, surfaceId, {
          callId: exec.callId,
          ...args.reason === undefined ? {} : { reason: args.reason },
        })
        return Promise.resolve({ status: 'closed', surfaceId: args.surfaceId })
      }
      if (!changes) throw new ToolArgsError(['update_ui requires at least one change or close'])
      const update: A2UISurfaceUpdateInput = {
        ...args.title === undefined ? {} : { title: args.title },
        ...args.placement === undefined ? {} : { placement: args.placement as A2UIPlacement },
        ...args.tree === undefined ? {} : { tree: readTree(args.tree, 'tree') },
        ...args.root === undefined ? {} : { root: args.root },
        ...args.components === undefined ? {} : { components: readComponents(args.components, 'components') },
        ...args.dataPatches === undefined ? {} : { dataPatches: readDataPatches(args.dataPatches, 'dataPatches') },
        ...args.replaceDataModel === undefined ? {} : { replaceDataModel: args.replaceDataModel },
      }
      let surface
      try {
        surface = ctx.a2ui.updateSurface(agent, surfaceId, update, { callId: exec.callId })
      } catch (thrown) {
        throw toToolError(thrown)
      }
      return Promise.resolve({
        status: 'updated',
        surfaceId: args.surfaceId,
        revision: surface.revision,
        componentCount: surface.components.length,
      })
    },
  })
}

/**
 * Register the model-facing surface tools.
 * @param ctx - context providing `ctx.tools` and `ctx.a2ui`.
 * @param config - foreground-wait bound and default placement.
 */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.tools.register(renderUiTool(ctx, config.maxWaitTimeoutSeconds ?? 300, config.defaultPlacement ?? 'inline'))
  ctx.tools.register(updateUiTool(ctx))
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: 'tool:a2ui',
      order: A2UI_PROMPT_ORDER,
      text: A2UI_PROMPT_TEXT,
      retirement: 'The render_ui and update_ui tools are no longer available. Their guidance no longer applies.',
    })
  })
}
