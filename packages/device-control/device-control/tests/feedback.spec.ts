import { describe, expect, it } from 'vitest'
import { resolveDeviceControlConfig } from '../src/config.ts'
import { computeTreeDiff, selectFeedbackTier, visualDirtyPct } from '../src/feedback.ts'
import { node, rect, segmentId, snapshot, visual } from './fixtures.ts'

const config = resolveDeviceControlConfig({})
const tree = snapshot({ nodes: [node({ shortId: 'root', role: 'window', name: 'Root' }), node({ shortId: 'a', name: 'A', parentShortId: 'root' })] })

describe('computeTreeDiff', () => {
  it('reports added, state, name, enabled, and removed controls with their union box', () => {
    const previous = snapshot({
      nodes: [
        node({ shortId: 'gone', name: 'Gone', physicalBox: rect(0, 0, 10, 10) }),
        node({ shortId: 'changed', name: 'Old', state: 'off', enabled: true, physicalBox: rect(10, 10, 10, 10) }),
        node({ shortId: 'same', name: 'Same', physicalBox: rect(50, 50, 10, 10) }),
      ],
    })
    const current = snapshot({
      nodes: [
        node({ shortId: 'same', name: 'Same', physicalBox: rect(50, 50, 10, 10) }),
        node({ shortId: 'changed', name: 'New', state: 'on', enabled: false, physicalBox: rect(10, 10, 10, 10) }),
        node({ shortId: 'added', name: 'Added', physicalBox: rect(100, 100, 10, 10) }),
      ],
    })
    expect(computeTreeDiff(previous, current)).toEqual({
      changes: [
        { kind: 'state', shortId: 'changed', role: 'button', name: 'New', physicalBox: rect(10, 10, 10, 10) },
        { kind: 'name', shortId: 'changed', role: 'button', name: 'New', physicalBox: rect(10, 10, 10, 10) },
        { kind: 'enabled', shortId: 'changed', role: 'button', name: 'New', physicalBox: rect(10, 10, 10, 10) },
        { kind: 'added', shortId: 'added', role: 'button', name: 'Added', physicalBox: rect(100, 100, 10, 10) },
        { kind: 'removed', shortId: 'gone', role: 'button', name: 'Gone', physicalBox: rect(0, 0, 10, 10) },
      ],
      unionBox: rect(0, 0, 110, 110),
    })
  })

  it('reports every current control as added without a baseline and nothing for identical trees', () => {
    expect(computeTreeDiff(undefined, tree)).toMatchObject({ changes: [{ kind: 'added', shortId: 'root' }, { kind: 'added', shortId: 'a' }], unionBox: rect(0, 0, 100, 50) })
    expect(computeTreeDiff(tree, tree)).toEqual({ changes: [], unionBox: undefined })
  })
})

describe('selectFeedbackTier', () => {
  const plan = (options: Partial<Parameters<typeof selectFeedbackTier>[0]> = {}) => selectFeedbackTier({
    treeDiff: computeTreeDiff(undefined, tree),
    visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 3, dirtyBoxes: [rect(0, 0, 90, 40)] }] }),
    postSnapshot: tree,
    explicitVisual: 'auto',
    explicitSom: true,
    config,
    ...options,
  })

  it('forces L3 for explicit full visuals or a disabled set-of-mark summary', () => {
    expect(plan({ explicitVisual: 'full' })).toBe('L3')
    expect(plan({ explicitSom: false })).toBe('L3')
  })

  it('selects L2 on external drift or a tree too sparse to carry feedback', () => {
    expect(plan({ postSnapshot: snapshot({ ...tree, seamContinuity: 'external_drift_detected' }) })).toBe('L2')
    expect(plan({ postSnapshot: snapshot({ nodes: [node({ shortId: 'root', role: 'window', name: 'Root' })] }) })).toBe('L2')
    expect(plan({ postSnapshot: snapshot({ nodes: [node({ shortId: 'a', name: 'A', parentShortId: 'root' })] }), config: resolveDeviceControlConfig({ feedback: { minNamedNodesForTreeOnly: 2 } }) })).toBe('L2')
  })

  it('selects L0 when every dirty box lies inside a changed control within tolerance', () => {
    expect(plan()).toBe('L0')
    expect(plan({ config: resolveDeviceControlConfig({ feedback: { treeDiffCoverTolerancePx: 50 } }), visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 3, dirtyBoxes: [rect(120, 60, 10, 10)] }] }) })).toBe('L0')
  })

  it('selects L1 for off-tree local changes, an initial snapshot, or a dirty box above the tree-only budget', () => {
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 3, dirtyBoxes: [rect(500, 500, 10, 10)] }] }) })).toBe('L1')
    expect(plan({ postSnapshot: snapshot({ ...tree, seamContinuity: 'initial' }) })).toBe('L1')
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 20, dirtyBoxes: [] }] }) })).toBe('L1')
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 5, dirtyBoxes: [] }] }) })).toBe('L1')
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'static', dirtyPct: 0, dirtyBoxes: [] }] }) })).toBe('L0')
    expect(plan({ treeDiff: { changes: [], unionBox: undefined } })).toBe('L1')
  })

  it('selects L2 above the full-anchor budget', () => {
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 55, dirtyBoxes: [] }] }) })).toBe('L1')
    expect(plan({ visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 60, dirtyBoxes: [] }] }) })).toBe('L2')
  })

  it('reports the largest segment dirty percentage', () => {
    expect(visualDirtyPct(visual({ segments: [{ segmentId: segmentId('a'), layout: 'static', dirtyPct: 1, dirtyBoxes: [] }, { segmentId: segmentId('b'), layout: 'static', dirtyPct: 9, dirtyBoxes: [] }] }))).toBe(9)
    expect(visualDirtyPct(visual())).toBe(0)
  })
})
