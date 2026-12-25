/** Cross-modal feedback planning: deterministic tree diffs and L0–L3 tier selection. */
import type { DeviceControlConfig } from './config.ts'
import type {
  FeedbackTier,
  PhysicalRect,
  TreeDiff,
  TreeDiffChange,
  TreeDiffChangeKind,
  UiNode,
  UiTreeSnapshot,
  VisualObservation,
} from './types.ts'

function unionOfRects(rects: readonly PhysicalRect[]): PhysicalRect | undefined {
  let union: PhysicalRect | undefined
  for (const rect of rects) union = union === undefined ? rect : {
    x: Math.min(union.x, rect.x),
    y: Math.min(union.y, rect.y),
    width: Math.max(union.x + union.width, rect.x + rect.width) - Math.min(union.x, rect.x),
    height: Math.max(union.y + union.height, rect.y + rect.height) - Math.min(union.y, rect.y),
  }
  return union
}

function change(kind: TreeDiffChangeKind, node: UiNode): TreeDiffChange {
  return { kind, shortId: node.shortId, role: node.role, name: node.name, physicalBox: node.physicalBox }
}

/**
 * Diff two snapshots by `shortId`: added and removed controls, then `state`, `name`, and `enabled`
 * changes in that order per control. `unionBox` is the bounding box of every changed control.
 * @param previous - baseline snapshot; `undefined` reports every current control as added.
 * @param current - snapshot taken after the action.
 * @returns the deterministic diff.
 */
export function computeTreeDiff(previous: UiTreeSnapshot | undefined, current: UiTreeSnapshot): TreeDiff {
  const before = new Map((previous?.nodes ?? []).map(node => [node.shortId, node]))
  const changes: TreeDiffChange[] = []
  for (const node of current.nodes) {
    const old = before.get(node.shortId)
    if (old === undefined) {
      changes.push(change('added', node))
      continue
    }
    if (old.state !== node.state) changes.push(change('state', node))
    if (old.name !== node.name) changes.push(change('name', node))
    if (old.enabled !== node.enabled) changes.push(change('enabled', node))
  }
  const currentIds = new Set(current.nodes.map(node => node.shortId))
  for (const node of previous?.nodes ?? []) {
    if (!currentIds.has(node.shortId)) changes.push(change('removed', node))
  }
  return { changes, unionBox: unionOfRects(changes.map(entry => entry.physicalBox)) }
}

function expand(rect: PhysicalRect, by: number): PhysicalRect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + 2 * by, height: rect.height + 2 * by }
}

function covers(outer: PhysicalRect, inner: PhysicalRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
}

/** Inputs of the feedback tier planner. */
export interface SelectFeedbackTierInput {
  readonly treeDiff: TreeDiff
  readonly visual: VisualObservation
  readonly postSnapshot: UiTreeSnapshot
  /** `full` forces the L3 full refresh. */
  readonly explicitVisual: 'auto' | 'full' | undefined
  /** `false` forces the L3 full refresh. */
  readonly explicitSom: boolean | undefined
  readonly config: DeviceControlConfig
}

/**
 * Largest changed-pixel percentage across every burst segment.
 * @param visual - burst observation.
 * @returns a percentage in `0..100`.
 */
export function visualDirtyPct(visual: VisualObservation): number {
  return Math.max(0, ...visual.segments.map(segment => segment.dirtyPct))
}

/**
 * Select the feedback volume for one completed action.
 *
 * | Tier | Condition | Images |
 * |---|---|---|
 * | `L3` | `explicitVisual` is `full` or `explicitSom` is `false` | full refresh |
 * | `L2` | post snapshot reports `external_drift_detected`, or fewer named controls than `minNamedNodesForTreeOnly` | anchor image |
 * | `L0` | `aligned`, dirty at most `maxTreeOnlyDirtyPct`, and every dirty box covered by a changed control box plus tolerance | none |
 * | `L1` | dirty percentage at most `fullAnchorDirtyPct` | ROI strip |
 * | `L2` | dirty percentage above `fullAnchorDirtyPct` | anchor image |
 *
 * @param input - tree diff, burst observation, post snapshot, explicit overrides, and resolved settings.
 * @returns the selected tier.
 */
export function selectFeedbackTier(input: SelectFeedbackTierInput): FeedbackTier {
  const { treeDiff, visual, postSnapshot, explicitVisual, explicitSom, config } = input
  if (explicitVisual === 'full' || explicitSom === false) return 'L3'
  if (postSnapshot.seamContinuity === 'external_drift_detected') return 'L2'
  const named = postSnapshot.nodes.filter(node => node.name.trim().length > 0 && node.parentShortId !== undefined).length
  if (named < config.feedback.minNamedNodesForTreeOnly) return 'L2'
  const dirtyPct = visualDirtyPct(visual)
  const tolerance = config.feedback.treeDiffCoverTolerancePx
  const covered = dirtyPct === 0 || visual.segments.every(segment =>
    segment.dirtyBoxes.length > 0 && segment.dirtyBoxes.every(dirty => treeDiff.changes.some(
      entry => covers(expand(entry.physicalBox, tolerance), dirty),
    )),
  )
  if (postSnapshot.seamContinuity === 'aligned' && dirtyPct <= config.feedback.maxTreeOnlyDirtyPct && covered) return 'L0'
  return dirtyPct <= config.feedback.fullAnchorDirtyPct ? 'L1' : 'L2'
}
