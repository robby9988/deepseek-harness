import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  MAX_A2UI_PROJECTED_SURFACES,
  a2uiSurfaceProjectionDefinition,
  applyA2UISurfaceEvent,
  foldA2UISurfaces,
} from '../src/projection.ts'
import type { A2UIComponentId, A2UISurfaceId, A2UISurfaceProjectionView } from '../src/types.ts'

function event<K extends SessionEvent['type']>(seq: number, type: K, data: SessionEvent<K>['data']): SessionEvent {
  return { type, seq: SessionSeq(seq), time: seq, data } as SessionEvent
}

function created(seq: number, surfaceId: string, waitForAction?: boolean, callId?: string): SessionEvent {
  return event(seq, 'a2ui/create', {
    surfaceId: brandString<A2UISurfaceId>(surfaceId),
    turn: 1,
    step: 1,
    catalogId: 'dsh.a2ui.v1',
    title: `Title ${surfaceId}`,
    placement: 'inline',
    root: brandString<A2UIComponentId>('root'),
    components: [{ id: brandString<A2UIComponentId>('root'), type: 'Column' }],
    dataModel: { a: 1 },
    ...(waitForAction === undefined ? {} : { waitForAction }),
    ...(callId === undefined ? {} : { callId: brandString<ToolCallId>(callId) }),
  })
}

function toolResult(seq: number, callId: string): SessionEvent {
  return event(seq, 'tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId: brandString<ToolCallId>(callId),
      content: [{ type: 'text', text: 'done' }],
      isError: false,
    }),
  })
}

function actionMessage(seq: number, surfaceId: string, context: unknown = { ok: true }): SessionEvent {
  return event(seq, 'user/message', createUserMessage({
    source: {
      kind: 'a2ui-action',
      surfaceId: brandString<A2UISurfaceId>(surfaceId),
      actionName: 'submit',
      sourceComponentId: 'root',
      callId: brandString<ToolCallId>('call_1'),
    },
    content: [{ type: 'text', text: JSON.stringify({ kind: 'a2ui_user_action', context }) }],
  }))
}

const empty: A2UISurfaceProjectionView = { surfaces: [] }

describe('applyA2UISurfaceEvent', () => {
  it('returns the same view for an unrelated event', () => {
    expect(applyA2UISurfaceEvent(empty, event(0, 'turn/start', { turn: 1 }))).toBe(empty)
  })

  it('projects a created surface at its first revision', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    expect(view.surfaces).toHaveLength(1)
    expect(view.surfaces[0]).toMatchObject({ surfaceId: 'one', status: 'active', revision: 1, turn: 1, step: 1 })
  })

  it('projects a created surface that waits for an action', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one', true))
    expect(view.surfaces[0]?.status).toBe('awaiting_action')
  })

  it('upserts a surface that already exists', () => {
    const first = applyA2UISurfaceEvent(empty, created(0, 'one'))
    const second = applyA2UISurfaceEvent(first, created(1, 'one'))
    expect(second.surfaces).toHaveLength(1)
    expect(second.surfaces[0]?.title).toBe('Title one')
  })

  it('applies an update, its patches, and its revision', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    const updated = applyA2UISurfaceEvent(view, event(1, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'),
      turn: 2,
      step: 3,
      callId: brandString<ToolCallId>('call_2'),
      title: 'Renamed',
      placement: 'float',
      root: brandString<A2UIComponentId>('next'),
      components: [{ id: brandString<A2UIComponentId>('next'), type: 'Text' }],
      replaceComponents: true,
      dataPatches: [{ path: '/b', value: 2 }],
      replaceDataModel: { a: 1 },
    }))
    expect(updated.surfaces[0]).toMatchObject({
      title: 'Renamed', placement: 'float', root: 'next', revision: 2, turn: 2, step: 3, callId: 'call_2',
    })
    expect(updated.surfaces[0]?.dataModel).toEqual({ a: 1, b: 2 })
    expect(updated.surfaces[0]?.components).toEqual([{ id: 'next', type: 'Text' }])
  })

  it('upserts components by id and keeps a data model the patch rejects', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    const updated = applyA2UISurfaceEvent(view, event(1, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'),
      turn: 1,
      step: 1,
      components: [{ id: brandString<A2UIComponentId>('root'), type: 'Text' }, { id: brandString<A2UIComponentId>('extra'), type: 'Row' }],
      dataPatches: [{ path: 'bad', value: 1 }],
    }))
    expect(updated.surfaces[0]?.components.map(component => component.id)).toEqual(['root', 'extra'])
    expect(updated.surfaces[0]?.dataModel).toEqual({ a: 1 })
  })

  it('ignores an update or delete that names no retained surface', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    expect(applyA2UISurfaceEvent(view, event(1, 'a2ui/update', { surfaceId: brandString<A2UISurfaceId>('ghost'), turn: 1, step: 1 }))).toBe(view)
    expect(applyA2UISurfaceEvent(view, event(1, 'a2ui/delete', { surfaceId: brandString<A2UISurfaceId>('ghost'), turn: 1, step: 1 }))).toBe(view)
  })

  it('closes a surface and keeps its revision history', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    const closed = applyA2UISurfaceEvent(view, event(1, 'a2ui/delete', { surfaceId: brandString<A2UISurfaceId>('one'), turn: 2, step: 2 }))
    expect(closed.surfaces[0]).toMatchObject({ status: 'closed', revision: 2, turn: 2 })
  })

  it('records a dispatched action and resumes a waiting surface', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one', true))
    const acted = applyA2UISurfaceEvent(view, actionMessage(1, 'one'))
    expect(acted.surfaces[0]?.status).toBe('active')
    expect(acted.surfaces[0]?.lastAction).toEqual({
      actionName: 'submit', sourceComponentId: 'root', context: { ok: true }, time: 1,
    })
  })

  it('keeps an already active surface active', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    expect(applyA2UISurfaceEvent(view, actionMessage(1, 'one')).surfaces[0]?.status).toBe('active')
  })

  it('records an action that carries no context', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    const acted = applyA2UISurfaceEvent(view, event(1, 'user/message', createUserMessage({
      source: { kind: 'a2ui-action', surfaceId: brandString<A2UISurfaceId>('one'), actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'a2ui_user_action' }) }],
    })))
    expect(acted.surfaces[0]?.lastAction?.context).toEqual({})
  })

  it('releases a waiting surface when its own call completes', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one', true, 'call_1'))
    const released = applyA2UISurfaceEvent(view, toolResult(1, 'call_1'))
    expect(released.surfaces[0]).toMatchObject({ status: 'active', revision: 1 })
  })

  it('ignores a result that matches no waiting surface', () => {
    const waiting = applyA2UISurfaceEvent(empty, created(0, 'one', true, 'call_1'))
    expect(applyA2UISurfaceEvent(waiting, toolResult(1, 'call_2'))).toBe(waiting)
    const active = applyA2UISurfaceEvent(empty, created(0, 'two', false, 'call_1'))
    expect(applyA2UISurfaceEvent(active, toolResult(1, 'call_1'))).toBe(active)
  })

  it('keeps the recorded action when an update lands', () => {
    const acted = applyA2UISurfaceEvent(applyA2UISurfaceEvent(empty, created(0, 'one')), actionMessage(1, 'one'))
    const updated = applyA2UISurfaceEvent(acted, event(2, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'), turn: 1, step: 1, title: 'Later',
    }))
    expect(updated.surfaces[0]?.lastAction?.actionName).toBe('submit')
  })

  it('preserves a waiting callId when an update arrives during awaiting_action', () => {
    const waiting = applyA2UISurfaceEvent(empty, created(0, 'one', true, 'render_call'))
    const updated = applyA2UISurfaceEvent(waiting, event(1, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'), turn: 1, step: 2, callId: brandString<ToolCallId>('update_call'), title: 'Updated',
    }))
    expect(updated.surfaces[0]?.callId).toBe('render_call')
    const afterUpdateResult = applyA2UISurfaceEvent(updated, toolResult(2, 'update_call'))
    expect(afterUpdateResult.surfaces[0]?.status).toBe('awaiting_action')
    const afterRenderResult = applyA2UISurfaceEvent(afterUpdateResult, toolResult(3, 'render_call'))
    expect(afterRenderResult.surfaces[0]?.status).toBe('active')
  })

  it('records lastAction carried directly by an a2ui/update event', () => {
    const waiting = applyA2UISurfaceEvent(empty, created(0, 'one', true, 'render_call'))
    const updated = applyA2UISurfaceEvent(waiting, event(1, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'),
      turn: 1,
      step: 2,
      lastAction: { actionName: 'submit', sourceComponentId: 'root', context: { ok: true }, time: 42 },
    }))
    expect(updated.surfaces[0]?.lastAction).toEqual({
      actionName: 'submit', sourceComponentId: 'root', context: { ok: true }, time: 42,
    })
  })

  it('sets callId on an awaiting surface that had none and rejects invalid action schemas', () => {
    const waiting = applyA2UISurfaceEvent(empty, created(0, 'one', true))
    const updated = applyA2UISurfaceEvent(waiting, event(1, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'), turn: 1, step: 2, callId: brandString<ToolCallId>('late_call'),
    }))
    expect(updated.surfaces[0]?.callId).toBe('late_call')
    expect(() => a2uiSurfaceProjectionDefinition.stateSchema.parse({
      inheritedEventCount: 0,
      turn: 1,
      step: 1,
      surfaces: {
        surfaces: [{
          surfaceId: 'one',
          catalogId: 'dsh.a2ui.v1',
          title: 'Title',
          placement: 'inline',
          root: 'root',
          components: [{
            id: 'root',
            type: 'Button',
            visible: { call: 'notAFunction', args: [] },
          }],
          dataModel: {},
          status: 'active',
          turn: 1,
          step: 1,
          revision: 1,
        }],
      },
    })).toThrow()
  })

  it('ignores messages that carry no usable action', () => {
    const view = applyA2UISurfaceEvent(empty, created(0, 'one'))
    expect(applyA2UISurfaceEvent(view, event(1, 'user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'hello' }],
    })))).toBe(view)
    expect(applyA2UISurfaceEvent(view, event(2, 'user/message', createUserMessage({
      source: { kind: 'a2ui-action', surfaceId: brandString<A2UISurfaceId>('ghost'), actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: '{}' }],
    })))).toBe(view)
    expect(applyA2UISurfaceEvent(view, event(3, 'user/message', createUserMessage({
      source: { kind: 'a2ui-action', surfaceId: brandString<A2UISurfaceId>('one'), actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: 'not json' }],
    })))).toBe(view)
    expect(applyA2UISurfaceEvent(view, event(4, 'user/message', createUserMessage({
      source: { kind: 'a2ui-action', surfaceId: brandString<A2UISurfaceId>('one'), actionName: 'go', sourceComponentId: 'root' },
      content: [],
    })))).toBe(view)
    expect(applyA2UISurfaceEvent(view, event(5, 'user/message', createUserMessage({
      source: { kind: 'a2ui-action', surfaceId: brandString<A2UISurfaceId>('one'), actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'other' }) }],
    })))).toBe(view)
  })
})

describe('surface bounds', () => {
  it('keeps a set that already fits', () => {
    const view = foldA2UISurfaces([created(0, 'one')])
    expect(view.surfaces).toHaveLength(1)
  })

  it('evicts the oldest closed surfaces before any active one', () => {
    const events: SessionEvent[] = []
    let seq = 0
    for (let index = 0; index < MAX_A2UI_PROJECTED_SURFACES + 2; index += 1) {
      events.push(created(seq, `s${String(index)}`))
      seq += 1
      if (index % 2 === 0) {
        events.push(event(seq, 'a2ui/delete', { surfaceId: brandString<A2UISurfaceId>(`s${String(index)}`), turn: 1, step: 1 }))
        seq += 1
      }
    }
    const view = foldA2UISurfaces(events)
    expect(view.surfaces.length).toBeLessThanOrEqual(MAX_A2UI_PROJECTED_SURFACES)
    expect(view.surfaces.map(surface => surface.surfaceId)).not.toContain('s0')
  })

  it('evicts the oldest surfaces when none is closed', () => {
    const events: SessionEvent[] = []
    for (let index = 0; index < MAX_A2UI_PROJECTED_SURFACES + 1; index += 1) events.push(created(index, `s${String(index)}`))
    const view = foldA2UISurfaces(events)
    expect(view.surfaces).toHaveLength(MAX_A2UI_PROJECTED_SURFACES)
    expect(view.surfaces[0]?.surfaceId).toBe('s1')
  })
})

describe('a2uiSurfaceProjectionDefinition', () => {
  it('starts empty and ignores inherited events', () => {
    const state = a2uiSurfaceProjectionDefinition.init({} as never, SessionLogOffset(2))
    expect(state.surfaces).toEqual({ surfaces: [] })
    expect(a2uiSurfaceProjectionDefinition.apply(state, created(0, 'one'))).toBe(state)
  })

  it('folds the position across the inherited prefix without touching the surfaces', () => {
    const state = a2uiSurfaceProjectionDefinition.init({} as never, SessionLogOffset(2))
    const turned = a2uiSurfaceProjectionDefinition.apply(state, event(0, 'turn/start', { turn: 3 }))
    expect(turned).toMatchObject({ turn: 3, step: 0 })
    expect(turned.surfaces).toBe(state.surfaces)
    const stepped = a2uiSurfaceProjectionDefinition.apply(turned, event(1, 'step/start', { turn: 3, step: 4 }))
    expect(stepped).toMatchObject({ turn: 3, step: 4 })
    expect(stepped.surfaces).toBe(state.surfaces)
  })

  it('keeps the latest turn and step and the surface view for a position-only event', () => {
    const state = a2uiSurfaceProjectionDefinition.init({} as never, SessionLogOffset(0))
    const created0 = a2uiSurfaceProjectionDefinition.apply(state, created(0, 'one'))
    const turned = a2uiSurfaceProjectionDefinition.apply(created0, event(1, 'turn/start', { turn: 2 }))
    expect(turned).toMatchObject({ turn: 2, step: 0 })
    expect(turned.surfaces).toBe(created0.surfaces)
    const stepped = a2uiSurfaceProjectionDefinition.apply(turned, event(2, 'step/start', { turn: 2, step: 5 }))
    expect(stepped).toMatchObject({ turn: 2, step: 5 })
    expect(stepped.surfaces).toBe(created0.surfaces)
    expect(a2uiSurfaceProjectionDefinition.wire.view(stepped)).toBe(created0.surfaces)
  })

  it('applies a committed event and keeps the state reference for an unrelated one', () => {
    const state = a2uiSurfaceProjectionDefinition.init({} as never, SessionLogOffset(0))
    const next = a2uiSurfaceProjectionDefinition.apply(state, created(0, 'one'))
    expect(next).not.toBe(state)
    expect(a2uiSurfaceProjectionDefinition.apply(next, event(1, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))).toBe(next)
    expect(a2uiSurfaceProjectionDefinition.wire.view(next)).toBe(next.surfaces)
  })

  it('restores a checkpoint and replays its suffix to the same view', () => {
    const prefix = [created(0, 'one'), created(1, 'two')]
    const suffix = [event(2, 'a2ui/update', {
      surfaceId: brandString<A2UISurfaceId>('one'), turn: 2, step: 1, title: 'Later',
    })]
    const checkpoint = a2uiSurfaceProjectionDefinition.stateSchema.parse(
      JSON.parse(JSON.stringify({ inheritedEventCount: 0, surfaces: foldA2UISurfaces(prefix), turn: 1, step: 1 })))
    const restored = suffix.reduce(a2uiSurfaceProjectionDefinition.apply, checkpoint)
    expect(restored.surfaces).toEqual(foldA2UISurfaces([...prefix, ...suffix]))
  })

  it('restores a checkpoint whose surface carries every optional member', () => {
    const restored = a2uiSurfaceProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify({
      inheritedEventCount: 0,
      turn: 1,
      step: 1,
      surfaces: {
        surfaces: [{
          surfaceId: 'one',
          catalogId: 'dsh.a2ui.v1',
          title: 'Title one',
          placement: 'inline',
          root: 'root',
          components: [
            {
              id: 'root',
              type: 'Column',
              props: { gap: 4 },
              visible: true,
              checks: [
                { condition: true, message: 'warn', severity: 'warning' },
                { condition: false, message: 'error' },
              ],
              action: { kind: 'event', name: 'go', context: { x: 1 }, includePaths: ['/a'], confirm: { title: 't', message: 'm' } },
              children: ['leaf'],
            },
            { id: 'leaf', type: 'Text', action: { kind: 'event', name: 'bare' } },
          ],
          dataModel: { a: 1 },
          status: 'active',
          turn: 1,
          step: 1,
          callId: 'call_1',
          revision: 1,
          lastAction: { actionName: 'go', sourceComponentId: 'root', context: { a: 1 }, time: 5 },
        }],
      },
    })))
    const surface = restored.surfaces.surfaces[0]
    expect(surface).toMatchObject({
      surfaceId: 'one', callId: 'call_1', revision: 1,
      lastAction: { actionName: 'go', sourceComponentId: 'root', context: { a: 1 }, time: 5 },
    })
    expect(surface?.components[0]).toEqual({
      id: 'root',
      type: 'Column',
      props: { gap: 4 },
      visible: true,
      checks: [
        { condition: true, message: 'warn', severity: 'warning' },
        { condition: false, message: 'error' },
      ],
      action: { kind: 'event', name: 'go', context: { x: 1 }, includePaths: ['/a'], confirm: { title: 't', message: 'm' } },
      children: ['leaf'],
    })
    expect(surface?.components[1]).toEqual({ id: 'leaf', type: 'Text', action: { kind: 'event', name: 'bare' } })
  })

  it('rejects a checkpoint that predates the position fields', () => {
    expect(() => a2uiSurfaceProjectionDefinition.stateSchema.parse({ inheritedEventCount: 0, surfaces: { surfaces: [] } }))
      .toThrow()
  })
})
