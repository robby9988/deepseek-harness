/**
 * Client-safe A2UI surface, action, and event types. The surface seam, the
 * model-facing tools, and the browser renderer all read this vocabulary; it
 * carries no runtime value and merges into the durable Session, message-source,
 * and projection tables.
 *
 * @module @deepseek-ai/dsh-a2ui/types
 */

import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type {} from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  A2UIComponentId,
  A2UIDataPatch,
  A2UIFlatComponent,
  A2UIPlacement,
  A2UISurfaceId,
} from '@deepseek-ai/dsh-util-a2ui-protocol'

export type {
  A2UICatalogDescriptor,
  A2UIComponentId,
  A2UICompiledSurface,
  A2UIDataPatch,
  A2UIFlatComponent,
  A2UIPlacement,
  A2UISurfaceId,
} from '@deepseek-ai/dsh-util-a2ui-protocol'

/** Lifecycle of one rendered surface: live, waiting for a user action, or closed. */
export type A2UISurfaceStatus = 'active' | 'awaiting_action' | 'closed'

/** One user action a surface dispatched into its Session. */
export interface A2UIActionRecord {
  /** Declared action name the model reads back. */
  readonly actionName: string
  /** Component whose action the user triggered. */
  readonly sourceComponentId: string
  /** Evaluated context the renderer dispatched with the action. */
  readonly context: Readonly<Record<string, JsonValue>>
  /** Host-clock time the action was recorded. */
  readonly time: number
}

/** One surface as every Client reads it. */
export interface A2UIProjectedSurface {
  /** Session-unique surface id. */
  readonly surfaceId: A2UISurfaceId
  /** Catalog the component types were compiled against. */
  readonly catalogId: string
  /** Human-facing surface title. */
  readonly title: string
  /** Where the surface renders. */
  readonly placement: A2UIPlacement
  /** Id of the root component. */
  readonly root: A2UIComponentId
  /** Every component of the surface. */
  readonly components: readonly A2UIFlatComponent[]
  /** Reactive data model every JSON Pointer binding reads. */
  readonly dataModel: Readonly<Record<string, JsonValue>>
  /** Lifecycle status of the surface. */
  readonly status: A2UISurfaceStatus
  /** Turn the surface was last written in. */
  readonly turn: number
  /** Step the surface was last written in. */
  readonly step: number
  /** Tool call that rendered the surface. */
  readonly callId?: ToolCallId
  /** Number of committed writes to this surface. */
  readonly revision: number
  /** Most recent user action the surface dispatched. */
  readonly lastAction?: A2UIActionRecord
}

/** Every surface of one Session, in creation order. */
export interface A2UISurfaceProjectionView {
  /** Surfaces the Session still retains. */
  readonly surfaces: readonly A2UIProjectedSurface[]
}

/** One user action a Client dispatches into a surface. */
export interface A2UIDispatchActionInput {
  /** Surface the action belongs to. */
  readonly surfaceId: A2UISurfaceId
  /** Declared action name. */
  readonly actionName: string
  /** Component whose action the user triggered. */
  readonly sourceComponentId: string
  /** Context the renderer evaluated for the action. */
  readonly context?: Readonly<Record<string, JsonValue>>
  /** Data-model edits the user made before triggering the action. */
  readonly dataPatches?: readonly A2UIDataPatch[]
}

/** Outcome of one dispatched action. */
export type A2UIDispatchActionResult =
  | { readonly accepted: true; readonly delivery: 'resolved_wait' | 'steered' }
  | { readonly accepted: false; readonly reason: 'not_found' | 'closed' }

/** Payload of the `a2ui/create` event. */
export interface A2UISurfaceCreateEvent {
  /** Session-unique surface id. */
  readonly surfaceId: A2UISurfaceId
  /** Turn that rendered the surface. */
  readonly turn: number
  /** Step that rendered the surface. */
  readonly step: number
  /** Tool call that rendered the surface. */
  readonly callId?: ToolCallId
  /** Catalog the component types were compiled against. */
  readonly catalogId: string
  /** Human-facing surface title. */
  readonly title: string
  /** Where the surface renders. */
  readonly placement: A2UIPlacement
  /** Id of the root component. */
  readonly root: A2UIComponentId
  /** Every component of the surface. */
  readonly components: readonly A2UIFlatComponent[]
  /** Reactive data model every JSON Pointer binding reads. */
  readonly dataModel: Readonly<Record<string, JsonValue>>
  /** Whether a foreground wait is waiting for an action on this surface. */
  readonly waitForAction?: boolean
}

/** Payload of the `a2ui/update` event. */
export interface A2UISurfaceUpdateEvent {
  /** Surface the update applies to. */
  readonly surfaceId: A2UISurfaceId
  /** Turn that wrote the update. */
  readonly turn: number
  /** Step that wrote the update. */
  readonly step: number
  /** Tool call that wrote the update. */
  readonly callId?: ToolCallId
  /** Replacement title. */
  readonly title?: string
  /** Replacement placement. */
  readonly placement?: A2UIPlacement
  /** Replacement root id. */
  readonly root?: A2UIComponentId
  /** Components upserted by id, or the whole replacement list with `replaceComponents`. */
  readonly components?: readonly A2UIFlatComponent[]
  /** Whether `components` replaces the whole list. */
  readonly replaceComponents?: boolean
  /** Pointer patches applied to the data model. */
  readonly dataPatches?: readonly A2UIDataPatch[]
  /** Replacement data model. */
  readonly replaceDataModel?: Readonly<Record<string, JsonValue>>
  /** Most recent user action recorded alongside this update (for foreground waits). */
  readonly lastAction?: A2UIActionRecord
}

/** Payload of the `a2ui/delete` event. */
export interface A2UISurfaceDeleteEvent {
  /** Surface being closed. */
  readonly surfaceId: A2UISurfaceId
  /** Turn that closed the surface. */
  readonly turn: number
  /** Step that closed the surface. */
  readonly step: number
  /** Tool call that closed the surface. */
  readonly callId?: ToolCallId
  /** Why the surface closed. */
  readonly reason?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Renders one new A2UI surface in this Session. Readers that do not know
     * the catalog preserve the payload without interpreting it.
     * @param data - the compiled surface and the turn that rendered it.
     */
    'a2ui/create': A2UISurfaceCreateEvent
    /**
     * Writes one partial change into a rendered surface. The payload is the
     * change, never the resulting surface, so replay re-applies it in order.
     * @param data - the changed fields and the turn that wrote them.
     */
    'a2ui/update': A2UISurfaceUpdateEvent
    /**
     * Closes one rendered surface. A closed surface stays readable and can
     * never accept an action again.
     * @param data - the closed surface and the turn that closed it.
     */
    'a2ui/delete': A2UISurfaceDeleteEvent
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * One A2UI surface action steered into the agent by `dsh-a2ui`. Readers
     * preserve this message without the producer; only the `a2uiSurfaces`
     * projection reads the kind to record the action and resume the surface.
     * @persistenceAttribution
     */
    'a2ui-action': {
      kind: 'a2ui-action'
      surfaceId: A2UISurfaceId
      actionName: string
      sourceComponentId: string
      callId?: ToolCallId
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Every surface this Session still retains, with its latest user action. */
    a2uiSurfaces: A2UISurfaceProjectionView
  }
}
