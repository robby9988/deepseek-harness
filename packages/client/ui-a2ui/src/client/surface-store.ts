/**
 * Local, per-surface viewing and interaction state shared by every presentation
 * of one surface: the inline Chat card, the Right Workbench tab, the floating
 * panel, and the Markdown fence preview. The Slot registry owns store
 * instances; this module exports only the factory so a plugin reload cannot
 * reuse a module-global handle.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { A2UIDataPatch } from '@deepseek-ai/dsh-util-a2ui-protocol'

/** Where the surface currently draws. */
export type A2UIDockedLocation = 'inline' | 'sidebar' | 'float'

/** One table's local view state. */
export interface A2UITableView {
  /** Column key the rows are sorted by; absent while unsorted. */
  sortBy?: string
  /** Direction of the active sort; absent while unsorted. */
  sortDir?: 'asc' | 'desc'
  /** Search query the rows are filtered by; absent while unfiltered. */
  query?: string
}

/** Local state of one surface identity inside one Session. */
export interface A2UISurfaceLocal {
  /** Server revision the uncommitted edits were made against. */
  baseRevision: number
  /** Monotonic version incremented on every local edit write. */
  patchVersion: number
  /** Edit version captured when the current in-flight dispatch started. */
  dispatchedPatchVersion: number
  /** Edits the user made and the Host has not committed yet. */
  localPatches: A2UIDataPatch[]
  /** Where the surface currently draws. */
  dockedLocation: A2UIDockedLocation
  /** One-click override of the global Simple presentation. */
  simpleExpanded: boolean
  /** Whether an action dispatch is in flight. */
  dispatching: boolean
  /** Localized actionable notice of the last failed dispatch, or null. */
  errorMessage: string | null
  /** Selected tab key per Tabs component id. */
  activeTabs: Record<string, string>
  /** Local view state per Table component id. */
  tableState: Record<string, A2UITableView>
}

/** Store state: one local entry per surface store key. */
export interface A2UISurfaceState {
  /** Local entries by surface store key. */
  byKey: Record<string, A2UISurfaceLocal>
}

type A2UISurfaceActions = {
  /** Replace the uncommitted edits and the server revision they were made against. */
  setPatches: (state: A2UISurfaceState, key: string, revision: number, patches: readonly A2UIDataPatch[]) => void
  /** Drop the surface's uncommitted edits. */
  clearPatches: (state: A2UISurfaceState, key: string) => void
  /** Drop the surface's uncommitted edits only if none changed since the current dispatch started. */
  clearDispatchedPatches: (state: A2UISurfaceState, key: string) => void
  /** Move the surface between the Chat card, the Workbench, and a floating panel. */
  setDockedLocation: (state: A2UISurfaceState, key: string, location: A2UIDockedLocation) => void
  /** Expand or collapse the Simple presentation for one surface. */
  setSimpleExpanded: (state: A2UISurfaceState, key: string, expanded: boolean) => void
  /** Mark an action dispatch in flight or settled. */
  setDispatching: (state: A2UISurfaceState, key: string, dispatching: boolean) => void
  /** Publish or clear the actionable notice of a failed dispatch. */
  setErrorMessage: (state: A2UISurfaceState, key: string, message: string | null) => void
  /** Select one tab of one Tabs component. */
  setActiveTab: (state: A2UISurfaceState, key: string, componentId: string, tabKey: string) => void
  /** Replace one Table component's local view state. */
  setTableView: (state: A2UISurfaceState, key: string, componentId: string, view: A2UITableView) => void
}

/** Fresh local state for a surface the store has never seen. */
function initialLocal(): A2UISurfaceLocal {
  return {
    baseRevision: 0,
    patchVersion: 0,
    dispatchedPatchVersion: 0,
    localPatches: [],
    dockedLocation: 'inline',
    simpleExpanded: false,
    dispatching: false,
    errorMessage: null,
    activeTabs: {},
    tableState: {},
  }
}

/** Shared default read for a key the store has never seen, so a selector keeps one reference. */
const DEFAULT_LOCAL: A2UISurfaceLocal = Object.freeze(initialLocal())

/** The store's entry for one surface identity, creating the default entry on first write. */
function entryOf(state: A2UISurfaceState, key: string): A2UISurfaceLocal {
  const existing = state.byKey[key]
  if (existing !== undefined) return existing
  const created = initialLocal()
  state.byKey[key] = created
  return created
}

/**
 * Stable store key of one surface identity inside one Session, shared by every
 * presentation that renders it.
 * @param sessionId - owning Session.
 * @param surfaceId - surface identity.
 * @returns the store key.
 */
export function a2uiSurfaceKey(sessionId: string, surfaceId: string): string {
  return `${sessionId}:${surfaceId}`
}

/**
 * Derive the local state one presentation renders with: a newer server revision
 * supersedes the uncommitted edits, so they read as empty until the user writes
 * again against the new revision.
 * @param stored - the store's entry for this surface, or undefined before its first write.
 * @param revision - server revision the presentation currently renders.
 * @returns the local state to render with.
 */
export function liveA2UISurfaceLocal(
  stored: A2UISurfaceLocal | undefined,
  revision: number,
): A2UISurfaceLocal {
  if (stored === undefined) return DEFAULT_LOCAL
  return stored.baseRevision === revision ? stored : { ...stored, localPatches: [] }
}

/**
 * Declare the shared A2UI surface store. Local edits survive remounts and are
 * shared by every presentation of the same surface, so an inline Chat card and
 * its Right Workbench tab never disagree.
 * @returns a store handle whose instance is owned by the Slot registry.
 */
export function createA2UISurfaceStore(): EngineStoreHandle<A2UISurfaceState, A2UISurfaceActions> {
  return defineStore({
    init: (): A2UISurfaceState => ({ byKey: {} }),
    actions: {
      setPatches: (state, key, revision, patches) => {
        const entry = entryOf(state, key)
        entry.baseRevision = revision
        entry.patchVersion += 1
        entry.localPatches = [...patches]
      },
      clearPatches: (state, key) => {
        entryOf(state, key).localPatches = []
      },
      clearDispatchedPatches: (state, key) => {
        const entry = entryOf(state, key)
        if (entry.patchVersion === entry.dispatchedPatchVersion) entry.localPatches = []
      },
      setDockedLocation: (state, key, location) => {
        entryOf(state, key).dockedLocation = location
      },
      setSimpleExpanded: (state, key, expanded) => {
        entryOf(state, key).simpleExpanded = expanded
      },
      setDispatching: (state, key, dispatching) => {
        const entry = entryOf(state, key)
        if (dispatching) entry.dispatchedPatchVersion = entry.patchVersion
        entry.dispatching = dispatching
      },
      setErrorMessage: (state, key, message) => {
        entryOf(state, key).errorMessage = message
      },
      setActiveTab: (state, key, componentId, tabKey) => {
        entryOf(state, key).activeTabs[componentId] = tabKey
      },
      setTableView: (state, key, componentId, view) => {
        entryOf(state, key).tableState[componentId] = view
      },
    },
  })
}

/** The store handle every A2UI registration declares. */
export type A2UISurfaceStore = ReturnType<typeof createA2UISurfaceStore>
