import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { describe, expect, it } from 'vitest'
import { resolveDeviceControlConfig } from '../src/config.ts'
import { escapeXmlAttr, escapeXmlText, pruneUiNodes, renderActionFeedbackXml, renderDeviceStateXml } from '../src/xml.ts'
import { node, rect, segmentId, snapshot, target, visual } from './fixtures.ts'

const config = resolveDeviceControlConfig({})

describe('XML escaping', () => {
  it('escapes entities, removes NUL, and normalizes line breaks in text', () => {
    expect(escapeXmlText('a&b<c>d\'"\0e\r\nf\rg', 100)).toBe('a&amp;b&lt;c&gt;d\'"e\nf\ng')
  })

  it('escapes quotes and flattens line breaks in attributes', () => {
    expect(escapeXmlAttr('a&b<c>"d"\'e\'\n\r\0', 100)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;  ')
  })

  it('truncates without splitting a surrogate pair', () => {
    expect(escapeXmlText('ab😀cd', 3)).toBe('ab')
    expect(escapeXmlText('ab😀cd', 4)).toBe('ab😀')
    expect(escapeXmlText('ab😀cd', 5)).toBe('ab😀c')
    expect(escapeXmlText('abc', 0)).toBe('')
    expect(escapeXmlAttr('😀', 0)).toBe('')
  })
})

describe('pruneUiNodes', () => {
  it('collapses empty custom wrappers and re-parents kept descendants', () => {
    const kept = pruneUiNodes([
      node({ shortId: 'wrap1', role: 'custom', name: '', patterns: [], parentShortId: 'wrap2' }),
      node({ shortId: 'wrap2', role: 'custom', name: '', patterns: [] }),
      node({ shortId: 'btn', name: 'Save', parentShortId: 'wrap1' }),
      node({ shortId: 'named', role: 'custom', name: 'Group', patterns: [], parentShortId: 'wrap2' }),
      node({ shortId: 'sensitive', role: 'custom', name: '', patterns: [], sensitive: true, parentShortId: 'wrap2' }),
      node({ shortId: 'pattern', role: 'custom', name: '', patterns: ['invoke'], parentShortId: 'wrap2' }),
      node({ shortId: 'password', role: 'custom', name: '', patterns: [], password: true, parentShortId: 'wrap2' }),
      node({ shortId: 'child', name: 'Child', parentShortId: 'named' }),
      node({ shortId: 'inner', role: 'custom', name: '', patterns: [], parentShortId: 'named' }),
      node({ shortId: 'leaf', name: 'Leaf', parentShortId: 'inner' }),
    ])
    expect(kept.map(entry => entry.shortId)).toEqual(['btn', 'named', 'sensitive', 'pattern', 'password', 'child', 'leaf'])
    expect(kept.map(entry => entry.parentShortId)).toEqual([undefined, undefined, undefined, undefined, undefined, 'named', 'named'])
    expect(kept[0]).toEqual(node({ shortId: 'btn', name: 'Save' }))
    expect(kept[6]).toEqual(node({ shortId: 'leaf', name: 'Leaf', parentShortId: 'named' }))
  })

  it('stops climbing at a cyclic parent chain', () => {
    const kept = pruneUiNodes([
      node({ shortId: 'w', role: 'custom', name: '', patterns: [], parentShortId: 'w' }),
      node({ shortId: 'a', name: 'A', parentShortId: 'w' }),
    ])
    expect(kept).toEqual([node({ shortId: 'a', name: 'A' })])
  })
})

describe('renderDeviceStateXml', () => {
  it('renders compact norm1000 XML with untrusted text marked and every control attribute', () => {
    const xml = renderDeviceStateXml({
      config,
      snapshot: snapshot({
        target: target({ title: 'A & B <C>', displayAppName: 'Note"pad' }),
        nodes: [
          node({ shortId: 'w', role: 'window', name: 'Root' }),
          node({ shortId: 'b', name: 'Save & Close', parentShortId: 'w', state: 'checked', normBox: [0, 0, 100, 200] }),
          node({ shortId: 'i', role: 'input', name: '', automationId: 'file<Name>', parentShortId: 'w', enabled: false }),
          node({ shortId: 'p', role: 'input', name: 'secret', password: true, state: 'hunter2', parentShortId: 'w', offscreen: true }),
          node({ shortId: 'c', role: 'checkbox', name: 'Read-only', sensitive: true, parentShortId: 'w' }),
          node({ shortId: 'x', role: 'custom', name: '', patterns: [] }),
          node({ shortId: 't', role: 'text', name: 'Hello\nworld', parentShortId: 'x' }),
        ],
      }),
    })
    expect(xml).toBe([
      '<device_state coord="norm1000" untrusted_screen_text="escaped" kind="windows-desktop" app="Note&quot;pad" window="A &amp; B &lt;C&gt;" seam="aligned" snapshot="snap-1" nodes="7">',
      '<ui_tree>',
      '<grp id="w" name="Root" box="0,0,100,50"/>',
      '<btn id="b" name="Save &amp; Close" box="0,0,100,200" state="checked" parent="w"/>',
      '<input id="i" aid="file&lt;Name&gt;" box="0,0,100,50" enabled="false" parent="w"/>',
      '<pwd id="p" name="secret" masked="true" box="0,0,100,50" offscreen="true" parent="w"/>',
      '<chk id="c" name="Read-only" box="0,0,100,50" sensitive="true" parent="w"/>',
      '<txt id="t" name="Hello world" box="0,0,100,50"/>',
      '</ui_tree>',
      '</device_state>',
    ].join('\n'))
    // Defense in depth: provider state text on a password node never reaches the model.
    expect(xml).not.toContain('hunter2')
  })

  it('truncates long names to maxTextChars', () => {
    const xml = renderDeviceStateXml({ config: resolveDeviceControlConfig({ feedback: { maxTextChars: 3 } }), snapshot: snapshot({ nodes: [node({ shortId: 'n', name: 'abcdef' })] }) })
    expect(xml).toContain('name="abc"')
  })
})

describe('renderActionFeedbackXml', () => {
  const attachment = { attachmentId: brandString<AttachmentId>('att-1'), mediaType: 'image/png', bytes: 10, width: 1, height: 1 } as const
  const base = {
    action: { type: 'invoke', shortId: 'b' } as const,
    detail: 'Invoked "Save" & closed',
    treeDiff: { changes: [{ kind: 'added' as const, shortId: 'n1', role: 'button' as const, name: 'Done', physicalBox: rect(1, 2, 3, 4) }], unionBox: rect(1, 2, 3, 4) },
    visual: visual({
      quiet: false,
      observedMs: 420,
      segments: [
        { segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 2.5, dirtyBoxes: [rect(0, 0, 1, 1), rect(5, 5, 1, 1)] },
        { segmentId: segmentId('sg2'), layout: 'anchor_with_roi_strip', dirtyPct: 7.25, dirtyBoxes: [], attachment },
      ],
    }),
    config,
  }

  it('renders the result, tree diff, and visual segments with images above L0', () => {
    const xml = renderActionFeedbackXml({ ...base, tier: 'L1' })
    expect(xml).toBe([
      '<action_feedback tier="L1" action="invoke" result="Invoked &quot;Save&quot; &amp; closed">',
      '<tree_diff changed="1" union="1,2,3,4">',
      '<change kind="added" id="n1" role="button" name="Done" box="1,2,3,4"/>',
      '</tree_diff>',
      '<visual segments="2" quiet="false" dirty="7.25" observed_ms="420">',
      '<segment id="sg1" layout="roi_strip_only" dirty="2.5" boxes="0,0,1,1;5,5,1,1"/>',
      '<segment id="sg2" layout="anchor_with_roi_strip" dirty="7.25" boxes="" image="att-1"/>',
      '</visual>',
      '</action_feedback>',
    ].join('\n'))
  })

  it('omits image references at L0 and the union box when nothing changed', () => {
    const xml = renderActionFeedbackXml({ ...base, tier: 'L0', treeDiff: { changes: [], unionBox: undefined }, visual: visual() })
    expect(xml).toContain('<tree_diff changed="0">')
    expect(xml).toContain('<visual segments="0" quiet="true" dirty="0" observed_ms="100">')
    expect(xml).not.toContain('image=')
  })
})
