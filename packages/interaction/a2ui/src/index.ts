/**
 * Service Definition for the A2UI surface capability seam (`ctx.a2ui`): the
 * validated surface catalog registry, the durable surface projection, and the
 * writes the model-facing tools and the browser Client dispatch through it.
 * The model-facing tools live in `@deepseek-ai/dsh-tool-a2ui`.
 *
 * @module @deepseek-ai/dsh-a2ui
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import z from '@deepseek-ai/schemastery'
import {
  BUILTIN_A2UI_CATALOG,
  DEFAULT_A2UI_LIMITS,
  applyA2UIDataPatches,
  applyA2UISurfaceUpdate,
  compileA2UISurface,
  getJsonPointer,
  type A2UICatalogDescriptor,
  type A2UICompileLimits,
  type A2UICompileOptions,
  type A2UICompiledSurface,
  type A2UISurfaceCompileInput,
  type A2UISurfaceId,
  type A2UISurfaceUpdateInput,
  type A2UIValidationIssue,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import { a2uiSurfaceProjectionDefinition, type A2UIProjectionState } from './projection.ts'
import type {
  A2UIDispatchActionInput,
  A2UIDispatchActionResult,
  A2UIProjectedSurface,
  A2UISurfaceCreateEvent,
  A2UISurfaceDeleteEvent,
  A2UISurfaceUpdateEvent,
} from './types.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Most serialized data-model bytes included in a steered action message when no `includePaths` are declared. */
const MAX_STEERED_DATA_BYTES = 4096

export type {
  A2UIActionRecord, A2UIDispatchActionInput, A2UIDispatchActionResult, A2UIProjectedSurface,
  A2UISurfaceCreateEvent, A2UISurfaceDeleteEvent, A2UISurfaceProjectionView, A2UISurfaceStatus,
  A2UISurfaceUpdateEvent,
} from './types.ts'
export { a2uiSurfaceProjectionDefinition, applyA2UISurfaceEvent, foldA2UISurfaces, MAX_A2UI_PROJECTED_SURFACES } from './projection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    a2ui: A2UIService
  }
}

/** Deployment-varying bounds of the A2UI surface seam. */
export interface Config {
  /** Maximum number of component nodes one surface may hold. */
  maxComponents?: number
  /** Maximum nesting depth of one surface's component graph. */
  maxDepth?: number
  /** Maximum serialized byte size of one surface's data model. */
  maxDataBytes?: number
  /** Maximum call nesting of one expression. */
  maxExpressionDepth?: number
  /** Maximum number of surfaces one Session may retain. */
  maxSurfacesPerSession?: number
  /** Default foreground wait for a surface action, in seconds. */
  defaultWaitTimeoutSeconds?: number
}

/** Outcome of one foreground wait for a surface action. */
export type A2UIAwaitActionResult =
  | { readonly status: 'resolved'; readonly action: A2UIDispatchActionInput }
  | { readonly status: 'pending' }

/** One live foreground wait for a surface action. */
interface A2UIForegroundWait {
  /** Settle the wait with its result. */
  readonly settle: (result: A2UIAwaitActionResult) => void
  /** Release the wait's timer and listeners. */
  readonly release: () => void
}

/** One turn and step position read from the surface projection. */
interface A2UIPosition {
  /** Turn the position belongs to. */
  readonly turn: number
  /** Step the position belongs to. */
  readonly step: number
}

/** Stable error taxonomy for a2ui failures. */
export class A2UIError extends HarnessError {
  /** Rejected properties of one surface, a patch, or an expression. */
  readonly issues: readonly A2UIValidationIssue[]

  constructor(message: string, code: string, issues: readonly A2UIValidationIssue[] = [], options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'A2UIError'
    this.issues = issues
  }
}

/** Cancellation the caller owns, delivered as an abort error. */
function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error('the a2ui foreground wait was aborted before the user acted')
  error.name = 'AbortError'
  return error
}

/** One surface as the compile and update reducers accept it. */
function compiledOf(surface: A2UIProjectedSurface): A2UICompiledSurface {
  return {
    surfaceId: surface.surfaceId,
    catalogId: surface.catalogId,
    title: surface.title,
    placement: surface.placement,
    root: surface.root,
    components: surface.components,
    dataModel: surface.dataModel,
  }
}

/** `ctx.a2ui`: the surface catalog registry, the surface projection, and the surface writes. */
export class A2UIService extends TypertRemoteService {
  static Config = z.object({
    maxComponents: z.number().step(1).min(1).default(DEFAULT_A2UI_LIMITS.maxComponents),
    maxDepth: z.number().step(1).min(1).default(DEFAULT_A2UI_LIMITS.maxDepth),
    maxDataBytes: z.number().step(1).min(1).default(DEFAULT_A2UI_LIMITS.maxDataBytes),
    maxExpressionDepth: z.number().step(1).min(0).default(DEFAULT_A2UI_LIMITS.maxExpressionDepth),
    maxSurfacesPerSession: z.number().step(1).min(1).default(64),
    defaultWaitTimeoutSeconds: z.number().step(1).min(1).default(120),
  })

  private a2uiProjectionHandle: ProjectionHandle<A2UIProjectionState> | undefined
  private readonly catalogs = new Map<string, A2UICatalogDescriptor>()
  private readonly waits = new Map<Agent, Map<A2UISurfaceId, A2UIForegroundWait>>()
  private readonly limits: A2UICompileLimits
  private readonly maxSurfacesPerSession: number
  private readonly defaultWaitTimeoutSeconds: number

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'a2ui')
    this.limits = {
      maxComponents: config.maxComponents ?? DEFAULT_A2UI_LIMITS.maxComponents,
      maxDepth: config.maxDepth ?? DEFAULT_A2UI_LIMITS.maxDepth,
      maxDataBytes: config.maxDataBytes ?? DEFAULT_A2UI_LIMITS.maxDataBytes,
      maxExpressionDepth: config.maxExpressionDepth ?? DEFAULT_A2UI_LIMITS.maxExpressionDepth,
    }
    this.maxSurfacesPerSession = config.maxSurfacesPerSession ?? 64
    this.defaultWaitTimeoutSeconds = config.defaultWaitTimeoutSeconds ?? 120
    this.catalogs.set(BUILTIN_A2UI_CATALOG.id, BUILTIN_A2UI_CATALOG)
    ctx.effect(() => () => {
      for (const calls of this.waits.values()) {
        for (const wait of calls.values()) wait.settle({ status: 'pending' })
      }
      this.waits.clear()
    }, 'a2ui: foreground waits')
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (ctx) => {
      this.a2uiProjectionHandle = await ctx.sessionProjections.register(a2uiSurfaceProjectionDefinition)
      return () => { this.a2uiProjectionHandle = undefined }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  private assertLiveRoot(agent: Agent): AgentRegistry {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) {
      throw new A2UIError('a2ui surfaces require the exact live calling agent', 'CALLER_NOT_LIVE')
    }
    if (agent.session.header.origin === 'subagent') {
      throw new A2UIError(
        'a2ui surfaces are unavailable while the calling agent is owned by another live agent',
        'DELEGATED_CALLER')
    }
    return agents
  }

  private positionOf(session: Session): A2UIPosition {
    const state = this.a2uiProjectionHandle?.stateOf(session)
    if (state === undefined) {
      throw new A2UIError('the a2ui surface projection is not registered', 'PROJECTION_UNAVAILABLE')
    }
    return { turn: state.turn, step: state.step }
  }

  private assertOpenTurn(agents: AgentRegistry, agent: Agent): A2UIPosition {
    if (agents.turnBoundaryOf(agent.session).openTurnStartSeq === null) {
      throw new A2UIError('a2ui surfaces require an open model turn', 'TURN_REQUIRED')
    }
    return this.positionOf(agent.session)
  }

  private compileOptions(): A2UICompileOptions {
    return { limits: this.limits, catalogs: [...this.catalogs.values()] }
  }

  private requireSurface(session: Session, surfaceId: A2UISurfaceId): A2UIProjectedSurface {
    const surface = this.getSurface(session, surfaceId)
    if (surface === undefined) {
      throw new A2UIError(`surface ${surfaceId} is not rendered in this Session`, 'SURFACE_NOT_FOUND')
    }
    if (surface.status === 'closed') {
      throw new A2UIError(`surface ${surfaceId} is closed`, 'SURFACE_CLOSED')
    }
    return surface
  }

  /**
   * Register one component catalog a surface may be compiled against.
   * @param descriptor - catalog identity and the component types it renders.
   * @returns the disposer that removes the catalog again.
   * @throws {A2UIError} `DUPLICATE_CATALOG` when the id is already registered.
   */
  registerCatalog(descriptor: A2UICatalogDescriptor): () => Promise<void> {
    if (this.catalogs.has(descriptor.id)) {
      throw new A2UIError(`catalog ${descriptor.id} is already registered`, 'DUPLICATE_CATALOG')
    }
    this.catalogs.set(descriptor.id, descriptor)
    return this.ctx.effect(() => () => { this.catalogs.delete(descriptor.id) }, 'a2ui: catalog')
  }

  /**
   * Read one registered catalog.
   * @param id - catalog identity.
   * @returns the registered catalog, or undefined when no catalog holds that id.
   */
  getCatalog(id: string): A2UICatalogDescriptor | undefined {
    return this.catalogs.get(id)
  }

  /**
   * List every registered catalog.
   * @returns the registered catalogs in registration order.
   */
  @Remote
  listCatalogs(): readonly A2UICatalogDescriptor[] {
    return [...this.catalogs.values()]
  }

  /**
   * List every surface one Session still retains.
   * @param session - Session whose surfaces are read.
   * @returns the retained surfaces in creation order.
   */
  listSurfaces(session: Session): readonly A2UIProjectedSurface[] {
    return this.a2uiProjectionHandle?.stateOf(session).surfaces.surfaces ?? []
  }

  /**
   * Read one retained surface.
   * @param session - Session whose surfaces are read.
   * @param surfaceId - surface identity.
   * @returns the surface, or undefined when this Session retains none by that id.
   */
  getSurface(session: Session, surfaceId: A2UISurfaceId): A2UIProjectedSurface | undefined {
    return this.listSurfaces(session).find(surface => surface.surfaceId === surfaceId)
  }

  /**
   * Render one new surface in a Session.
   * @param agent - Live root agent owning the Session.
   * @param input - surface as the model submitted it.
   * @param options - tool call and foreground-wait declaration.
   * @returns the compiled surface the Session now records.
   * @throws {A2UIError} `INVALID_SURFACE` with one issue per rejected property,
   *   `SURFACE_LIMIT` when a surface id the Session does not retain would exceed
   *   the configured maximum, `CALLER_NOT_LIVE`, `DELEGATED_CALLER`, or `TURN_REQUIRED`.
   */
  createSurface(
    agent: Agent,
    input: A2UISurfaceCompileInput,
    options: { callId?: ToolCallId; waitForAction?: boolean } = {},
  ): A2UICompiledSurface {
    const agents = this.assertLiveRoot(agent)
    const position = this.assertOpenTurn(agents, agent)
    const compiled = compileA2UISurface(input, this.compileOptions())
    if (!compiled.ok) {
      throw new A2UIError('the surface is not valid', 'INVALID_SURFACE', compiled.issues)
    }
    const retained = this.listSurfaces(agent.session)
    const activeCount = retained.filter(surface => surface.status !== 'closed').length
    const existing = retained.find(surface => surface.surfaceId === compiled.surface.surfaceId)
    if (activeCount >= this.maxSurfacesPerSession
      && (existing === undefined || existing.status === 'closed')) {
      throw new A2UIError(
        `this Session already retains ${String(this.maxSurfacesPerSession)} active surfaces`,
        'SURFACE_LIMIT')
    }
    this.waits.get(agent)?.get(compiled.surface.surfaceId)?.settle({ status: 'pending' })
    const event: A2UISurfaceCreateEvent = {
      surfaceId: compiled.surface.surfaceId,
      turn: position.turn,
      step: position.step,
      ...(options.callId === undefined ? {} : { callId: options.callId }),
      catalogId: compiled.surface.catalogId,
      title: compiled.surface.title,
      placement: compiled.surface.placement,
      root: compiled.surface.root,
      components: compiled.surface.components,
      dataModel: compiled.surface.dataModel,
      ...(options.waitForAction === undefined ? {} : { waitForAction: options.waitForAction }),
    }
    agent.session.append('a2ui/create', event)
    return compiled.surface
  }

  /**
   * Apply one partial change to a rendered surface.
   * @param agent - Live root agent owning the Session.
   * @param surfaceId - surface the change applies to.
   * @param update - partial change.
   * @param options - tool call that wrote the change.
   * @returns the surface as it now stands.
   * @throws {A2UIError} `SURFACE_NOT_FOUND`, `SURFACE_CLOSED`, `INVALID_SURFACE`,
   *   `CALLER_NOT_LIVE`, `DELEGATED_CALLER`, or `TURN_REQUIRED`.
   */
  updateSurface(
    agent: Agent,
    surfaceId: A2UISurfaceId,
    update: A2UISurfaceUpdateInput,
    options: { callId?: ToolCallId } = {},
  ): A2UICompiledSurface & { readonly revision: number } {
    const agents = this.assertLiveRoot(agent)
    const position = this.assertOpenTurn(agents, agent)
    const current = this.requireSurface(agent.session, surfaceId)
    const updated = applyA2UISurfaceUpdate(compiledOf(current), update, this.compileOptions())
    if (!updated.ok) {
      throw new A2UIError('the update is not valid', 'INVALID_SURFACE', updated.issues)
    }
    const event: A2UISurfaceUpdateEvent = {
      surfaceId,
      turn: position.turn,
      step: position.step,
      ...(options.callId === undefined ? {} : { callId: options.callId }),
      ...(update.title === undefined ? {} : { title: update.title }),
      ...(update.placement === undefined ? {} : { placement: update.placement }),
      ...(update.tree === undefined && update.components === undefined
        ? (update.root === undefined ? {} : { root: updated.surface.root })
        : {
          root: updated.surface.root,
          components: updated.surface.components,
          replaceComponents: true,
        }),
      ...(update.dataPatches === undefined ? {} : { dataPatches: update.dataPatches }),
      ...(update.replaceDataModel === undefined ? {} : { replaceDataModel: update.replaceDataModel }),
    }
    agent.session.append('a2ui/update', event)
    return { ...updated.surface, revision: current.revision + 1 }
  }

  /**
   * Close one rendered surface and release any foreground wait on it.
   * @param agent - Live root agent owning the Session.
   * @param surfaceId - surface being closed.
   * @param options - tool call that closed the surface and the recorded reason.
   * @throws {A2UIError} `SURFACE_NOT_FOUND`, `SURFACE_CLOSED`, `CALLER_NOT_LIVE`,
   *   `DELEGATED_CALLER`, or `TURN_REQUIRED`.
   */
  deleteSurface(agent: Agent, surfaceId: A2UISurfaceId, options: { callId?: ToolCallId; reason?: string } = {}): void {
    const agents = this.assertLiveRoot(agent)
    const position = this.assertOpenTurn(agents, agent)
    this.requireSurface(agent.session, surfaceId)
    this.waits.get(agent)?.get(surfaceId)?.settle({ status: 'pending' })
    const event: A2UISurfaceDeleteEvent = {
      surfaceId,
      turn: position.turn,
      step: position.step,
      ...(options.callId === undefined ? {} : { callId: options.callId }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    }
    agent.session.append('a2ui/delete', event)
  }

  /**
   * Wait in the foreground for the user to trigger an action on one surface.
   *
   * A timeout leaves the surface active, so a later click still steers the
   * action into the agent.
   * @param agent - Live root agent owning the Session.
   * @param surfaceId - surface the wait attaches to.
   * @param options - optional timeout and the caller's cancellation signal.
   * @returns the dispatched action, or a pending result when the window closed.
   *   A wait this surface already holds is settled as pending and released first.
   * @throws {A2UIError} `SURFACE_NOT_FOUND`, `SURFACE_CLOSED`, `CALLER_NOT_LIVE`,
   *   or `DELEGATED_CALLER`; the caller's abort reason when the signal aborts.
   */
  awaitAction(
    agent: Agent,
    surfaceId: A2UISurfaceId,
    options: { timeoutMs?: number; signal: AbortSignal },
  ): Promise<A2UIAwaitActionResult> {
    this.assertLiveRoot(agent)
    this.requireSurface(agent.session, surfaceId)
    const timeoutMs = options.timeoutMs ?? this.defaultWaitTimeoutSeconds * 1000
    return new Promise<A2UIAwaitActionResult>((resolve, reject) => {
      this.waits.get(agent)?.get(surfaceId)?.settle({ status: 'pending' })
      const calls = this.waits.get(agent) ?? new Map<A2UISurfaceId, A2UIForegroundWait>()
      this.waits.set(agent, calls)
      const release = (): void => {
        clearTimeout(timer)
        options.signal.removeEventListener('abort', onAbort)
        calls.delete(surfaceId)
        if (calls.size === 0) this.waits.delete(agent)
      }
      const settle = (result: A2UIAwaitActionResult): void => {
        release()
        resolve(result)
      }
      const onAbort = (): void => {
        release()
        reject(abortError(options.signal.reason))
      }
      const timer = setTimeout(() => { settle({ status: 'pending' }) }, Math.max(0, timeoutMs))
      calls.set(surfaceId, { settle, release })
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Dispatch one user action from a rendered surface into the agent.
   *
   * Data-model edits the user made before the action are committed to the
   * Session log first, so the agent reads the state the user saw. A foreground
   * wait on the surface resolves with the action; otherwise the action is
   * steered into the running turn as a user message.
   * @param agent - Live root agent owning the Session.
   * @param input - surface, action, and the edits the user made.
   * @returns how the action was delivered, or why the surface refused it.
   * @throws {A2UIError} `INVALID_PATCHES` when the surface cannot accept the
   *   user's edits or the patched data model exceeds the configured byte bound,
   *   `CALLER_NOT_LIVE`, or `DELEGATED_CALLER`.
   */
  @Remote
  dispatchAction(agent: Agent, input: A2UIDispatchActionInput): A2UIDispatchActionResult {
    this.assertLiveRoot(agent)
    const surface = this.getSurface(agent.session, input.surfaceId)
    if (surface === undefined) return { accepted: false, reason: 'not_found' }
    if (surface.status === 'closed') return { accepted: false, reason: 'closed' }
    const component = surface.components.find(entry => entry.id === input.sourceComponentId)
    if (component === undefined || component.action?.kind !== 'event' || component.action.name !== input.actionName) {
      throw new A2UIError('the action does not match a declared event action on this surface', 'INVALID_ACTION', [{
        path: 'actionName',
        code: 'UNKNOWN_ACTION',
        message: `${JSON.stringify(input.actionName)} is not declared on component ${JSON.stringify(input.sourceComponentId)}`,
      }])
    }
    if (input.context !== undefined) {
      const contextBytes = Buffer.byteLength(JSON.stringify(input.context), 'utf8')
      if (contextBytes > this.limits.maxDataBytes) {
        throw new A2UIError('the action context exceeds the configured byte bound', 'INVALID_ACTION', [{
          path: 'context',
          code: 'MAX_DATA_BYTES_EXCEEDED',
          message: `the action context serializes to ${String(contextBytes)} bytes, above the ${String(this.limits.maxDataBytes)} byte limit`,
        }])
      }
    }
    let dataModel = surface.dataModel
    const dataPatches = input.dataPatches
    const hasPatches = dataPatches !== undefined && dataPatches.length > 0
    if (hasPatches) {
      const patched = applyA2UIDataPatches(dataModel, dataPatches)
      if (!patched.ok) {
        throw new A2UIError('the action carries data-model edits this surface cannot accept', 'INVALID_PATCHES', patched.issues)
      }
      const bytes = Buffer.byteLength(JSON.stringify(patched.dataModel), 'utf8')
      if (bytes > this.limits.maxDataBytes) {
        throw new A2UIError('the action carries data-model edits this surface cannot accept', 'INVALID_PATCHES', [{
          path: 'dataModel',
          code: 'MAX_DATA_BYTES_EXCEEDED',
          message: `the data model serializes to ${String(bytes)} bytes, above the ${String(this.limits.maxDataBytes)} byte limit`,
        }])
      }
      dataModel = patched.dataModel
    }
    const wait = this.waits.get(agent)?.get(input.surfaceId)
    if (wait !== undefined) {
      const position = this.positionOf(agent.session)
      agent.session.append('a2ui/update', {
        surfaceId: input.surfaceId,
        turn: position.turn,
        step: position.step,
        ...(hasPatches ? { dataPatches } : {}),
        lastAction: {
          actionName: input.actionName,
          sourceComponentId: input.sourceComponentId,
          context: input.context ?? {},
          time: Date.now(),
        },
      })
      wait.settle({ status: 'resolved', action: input })
      return { accepted: true, delivery: 'resolved_wait' }
    }
    if (hasPatches) {
      const position = this.positionOf(agent.session)
      agent.session.append('a2ui/update', {
        surfaceId: input.surfaceId,
        turn: position.turn,
        step: position.step,
        dataPatches,
      })
    }
    const declaredIncludePaths = component.action.includePaths
    const payload: Record<string, JsonValue> = {
      kind: 'a2ui_user_action',
      surfaceId: input.surfaceId,
      actionName: input.actionName,
      sourceComponentId: input.sourceComponentId,
      context: input.context ?? {},
      ...(hasPatches
        ? {
          patches: dataPatches.map(patch => ('remove' in patch
            ? { path: patch.path, remove: true }
            : { path: patch.path, value: patch.value })),
        }
        : {}),
    }
    if (declaredIncludePaths !== undefined) {
      const included: Record<string, JsonValue> = {}
      for (const pointer of declaredIncludePaths) {
        const value = getJsonPointer(dataModel, pointer)
        if (value !== undefined) {
          Object.defineProperty(included, pointer, { value, enumerable: true, writable: true, configurable: true })
        }
      }
      payload['includePaths'] = [...declaredIncludePaths]
      payload['includedData'] = included
    } else if (Buffer.byteLength(JSON.stringify(dataModel), 'utf8') <= MAX_STEERED_DATA_BYTES) {
      payload['dataModel'] = dataModel
    } else {
      payload['dataModelTruncated'] = true
      payload['dataModelKeys'] = Object.keys(dataModel)
    }
    const message = createUserMessage({
      source: {
        kind: 'a2ui-action',
        surfaceId: input.surfaceId,
        actionName: input.actionName,
        sourceComponentId: input.sourceComponentId,
        ...(surface.callId === undefined ? {} : { callId: surface.callId }),
      },
      content: [{
        type: 'text',
        text: JSON.stringify(payload),
      }],
    })
    agent.steer(message)
    return { accepted: true, delivery: 'steered' }
  }
}

export default A2UIService
