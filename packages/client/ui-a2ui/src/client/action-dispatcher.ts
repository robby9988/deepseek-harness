/**
 * Action dispatch from one rendered surface back into its Session's agent.
 * The helper lives in the plugin's apply world: it reads the generated A2UI
 * Remote namespace, commits the user's uncommitted edits with the action, and
 * writes the shared surface store's settlement so every presentation of the
 * surface agrees.
 */
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  A2UIDispatchActionInput, A2UIDispatchActionResult, RemoteResult,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { A2UIDataPatch, A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { a2uiSurfaceKey, type A2UISurfaceStore } from './surface-store.ts'

/** One user action a surface asks to dispatch. */
export interface A2UIDispatchRequest {
  /** Surface the action belongs to. */
  readonly surfaceId: A2UISurfaceId
  /** Declared action name. */
  readonly actionName: string
  /** Component whose action the user triggered. */
  readonly sourceComponentId: string
  /** Context the renderer evaluated for the action. */
  readonly context?: Readonly<Record<string, JsonValue>>
}

/** How one dispatched action settled. */
export type A2UIDispatchOutcome = 'accepted' | 'not_found' | 'closed' | 'failed'

/** Localized actionable notices the dispatcher publishes for each refusal. */
export interface A2UIDispatchMessages {
  /** The surface no longer exists in the Session. */
  readonly notFound: string
  /** The surface is closed and can never accept an action again. */
  readonly closed: string
  /** The action could not be delivered. */
  readonly failed: string
  /** The submitted patches could not be accepted. */
  readonly invalidPatches?: string
  /** The caller is not authorized to dispatch the action. */
  readonly unauthorized?: string
}

/** Substrings in a failed Remote call identifying an authorization denial. */
const UNAUTHORIZED_MARKERS = ['caller_not_live', 'delegated_caller', 'owner-only', 'unauthorized', 'forbidden'] as const

/** Pick the localized notice matching a failed Remote result. */
function errorNoticeOf(
  error: { readonly code: string; readonly message: string },
  messages: A2UIDispatchMessages,
): string {
  const detail = `${error.code} ${error.message}`.toLowerCase()
  if (messages.invalidPatches !== undefined
    && (detail.includes('invalid_patches') || error.code === 'gateway/bad-request')) {
    return messages.invalidPatches
  }
  if (messages.unauthorized !== undefined && UNAUTHORIZED_MARKERS.some(marker => detail.includes(marker))) {
    return messages.unauthorized
  }
  return messages.failed
}

/** What the dispatcher needs from the plugin body. */
export interface A2UIDispatcherDeps {
  /** Generated A2UI Remote call bound to the plugin's own context. */
  readonly send: (sessionId: SessionId, input: A2UIDispatchActionInput) => Promise<RemoteResult<A2UIDispatchActionResult>>
  /** Baked actions of the surface store instance that owns this Session. */
  readonly actions: BoundActions<A2UISurfaceStore>
  /** Localized notices for each refusal. */
  readonly messages: A2UIDispatchMessages
}

/**
 * Build one surface's dispatch verb. The verb commits the user's uncommitted
 * edits with the action; an accepted action clears them, and every refusal
 * keeps them and publishes an actionable notice instead.
 * @param deps - Remote call, store actions, and localized refusal notices.
 * @returns the dispatch function the inject face hands to the renderers.
 */
export function createA2UIActionDispatcher(deps: A2UIDispatcherDeps): (
  sessionId: SessionId,
  request: A2UIDispatchRequest,
  patches: readonly A2UIDataPatch[],
) => Promise<A2UIDispatchOutcome> {
  return async (sessionId, request, patches) => {
    const key = a2uiSurfaceKey(String(sessionId), String(request.surfaceId))
    deps.actions.setDispatching(key, true)
    const input: A2UIDispatchActionInput = {
      surfaceId: request.surfaceId,
      actionName: request.actionName,
      sourceComponentId: request.sourceComponentId,
      ...request.context === undefined ? {} : { context: request.context },
      ...patches.length === 0 ? {} : { dataPatches: patches },
    }
    const settle = (outcome: A2UIDispatchOutcome, message: string | null): A2UIDispatchOutcome => {
      deps.actions.setDispatching(key, false)
      if (outcome === 'accepted') deps.actions.clearDispatchedPatches(key)
      deps.actions.setErrorMessage(key, message)
      return outcome
    }
    let result: RemoteResult<A2UIDispatchActionResult>
    try {
      result = await deps.send(sessionId, input)
    } catch (error) {
      // An assembly fault never reached the Host: the edits stay and the notice says so.
      void error
      return settle('failed', deps.messages.failed)
    }
    if (!result.ok) return settle('failed', errorNoticeOf(result.error, deps.messages))
    if (result.value.accepted) return settle('accepted', null)
    return result.value.reason === 'not_found'
      ? settle('not_found', deps.messages.notFound)
      : settle('closed', deps.messages.closed)
  }
}
