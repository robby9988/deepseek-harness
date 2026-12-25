/** Host-only `skillUsage` Session Projection unit: folding, reference stability, schema, and checkpoint replay. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, {
  SessionLogOffset, SessionSeq, type SessionEvent, type SessionEventMap, type SessionHeader, type SessionId,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  skillUsageProjectionDefinition, skillUsageProjectionStateSchema, type SkillUsageProjectionState,
} from '../src/usage-projection.ts'

type CallId = SessionEventMap['tool/call']['callId']
type MessageId = SessionEventMap['user/message']['id']

function toolCallEvent(seq: number, time: number, name: string, rawArgs: string): SessionEvent<'tool/call'> {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: `call-${seq}` as CallId, name, arguments: rawArgs },
  }
}

function toolResultEvent(
  seq: number,
  time: number,
  callId: string,
  isError = false,
): SessionEvent<'tool/result'> {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: `tr-${seq}` as MessageId,
        toolCallId: callId as CallId,
        content: [{ type: 'text', text: isError ? 'failed' : 'ok' }],
        source: { kind: 'tool', callId: callId as CallId },
        ...isError ? { isError: true } : {},
      },
    },
  }
}

function userMessageEvent(
  seq: number,
  time: number,
  source: SessionEventMap['user/message']['source'],
): SessionEvent<'user/message'> {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      role: 'user',
      id: `msg-${seq}` as MessageId,
      content: [{ type: 'text', text: 'hello' }],
      source,
    },
  }
}

async function mountSessionHarness() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const handle = await ctx.sessionProjections.register(skillUsageProjectionDefinition)
  return { ctx, sessions: ctx.sessions, projections: ctx.sessionProjections, handle }
}

describe('skillUsageProjectionDefinition', () => {
  it('validates strict plain-JSON state and rejects malformed shapes', () => {
    expect(skillUsageProjectionStateSchema.parse({
      skills: { alpha: { modelCount: 2, manualCount: 1, lastUsedAt: 100 } },
    })).toEqual({ skills: { alpha: { modelCount: 2, manualCount: 1, lastUsedAt: 100 } } })

    expect(skillUsageProjectionStateSchema.parse({
      skills: { alpha: { modelCount: 2, manualCount: 1, lastUsedAt: 100 } },
      pendingCalls: { 'c-1': 'alpha' },
    })).toEqual({
      skills: { alpha: { modelCount: 2, manualCount: 1, lastUsedAt: 100 } },
      pendingCalls: { 'c-1': 'alpha' },
    })

    for (const invalid of [
      { skills: {}, extra: true },
      { skills: { alpha: { modelCount: 1, manualCount: 0, lastUsedAt: 0, extra: 1 } } },
      { skills: { alpha: { modelCount: -1, manualCount: 0, lastUsedAt: 0 } } },
      { skills: { alpha: { modelCount: 1.5, manualCount: 0, lastUsedAt: 0 } } },
      { skills: { alpha: { modelCount: 0, manualCount: -1, lastUsedAt: 0 } } },
      { skills: { alpha: { modelCount: 0, manualCount: 0, lastUsedAt: -5 } } },
    ]) {
      expect(() => skillUsageProjectionStateSchema.parse(invalid)).toThrow()
    }
  })

  it('folds valid manual and model invocations and preserves reference equality on unrelated events', () => {
    const header: SessionHeader = { version: 4, id: 's-1' as SessionId, createdAt: 0, isSeeded: false }
    const initA = skillUsageProjectionDefinition.init(header, SessionLogOffset(0))
    const initB = skillUsageProjectionDefinition.init(header, SessionLogOffset(0))
    expect(Object.is(initA, initB)).toBe(true)

    const unrelated: SessionEvent[] = [
      { seq: SessionSeq(0), time: 10, type: 'turn/start', data: { turn: 1 } },
      userMessageEvent(1, 11, { kind: 'user' }),
      userMessageEvent(2, 12, { kind: 'skill-invocation', name: 'Bad_Name', form: 'instructions' }),
      userMessageEvent(3, 13, JSON.parse('{"kind":"skill-invocation","name":123,"form":"instructions"}')),
      toolCallEvent(4, 14, 'bash', '{"name":"alpha"}'),
      toolCallEvent(5, 15, 'skill', '{not-json'),
      toolCallEvent(6, 16, 'skill', 'null'),
      toolCallEvent(7, 17, 'skill', '{"name":"InvalidName"}'),
      toolCallEvent(8, 18, 'skill', '{}'),
    ]
    for (const event of unrelated) {
      const next = skillUsageProjectionDefinition.apply(initA, event)
      expect(Object.is(next, initA)).toBe(true)
    }

    let state: SkillUsageProjectionState = initA
    state = skillUsageProjectionDefinition.apply(state, userMessageEvent(10, 500, {
      kind: 'skill-invocation', name: 'alpha', form: 'instructions',
    }))
    state = skillUsageProjectionDefinition.apply(state, toolCallEvent(11, 400, 'skill', '{"name":"alpha"}'))
    state = skillUsageProjectionDefinition.apply(state, toolResultEvent(12, 450, 'call-11'))
    state = skillUsageProjectionDefinition.apply(state, toolCallEvent(13, 700, 'skill', '{"name":"beta"}'))
    state = skillUsageProjectionDefinition.apply(state, toolResultEvent(14, 800, 'call-13'))
    // Failed tool/result clears pending call without incrementing modelCount.
    state = skillUsageProjectionDefinition.apply(state, toolCallEvent(15, 810, 'skill', '{"name":"gamma"}'))
    state = skillUsageProjectionDefinition.apply(state, toolResultEvent(16, 820, 'call-15', true))
    // Unknown tool/result is ignored both with and without pending calls.
    const unchanged = skillUsageProjectionDefinition.apply(state, toolResultEvent(17, 830, 'missing'))
    expect(Object.is(unchanged, state)).toBe(true)
    const pendingState = skillUsageProjectionDefinition.apply(state, toolCallEvent(18, 840, 'skill', '{"name":"delta"}'))
    const unmatchedWithPending = skillUsageProjectionDefinition.apply(pendingState, toolResultEvent(19, 850, 'other'))
    expect(Object.is(unmatchedWithPending, pendingState)).toBe(true)
    state = skillUsageProjectionDefinition.apply(state, userMessageEvent(20, 900, {
      kind: 'skill-invocation', name: 'alpha', form: 'instructions',
    }))
    expect(state).toEqual({
      skills: {
        alpha: { modelCount: 1, manualCount: 2, lastUsedAt: 900 },
        beta: { modelCount: 1, manualCount: 0, lastUsedAt: 800 },
      },
    })
  })

  it('bounds pendingCalls at 64 and evicts the oldest skill (tie-breaking by name) above 256 skills', () => {
    const header: SessionHeader = { version: 4, id: 's-cap' as SessionId, createdAt: 0, isSeeded: false }
    let state: SkillUsageProjectionState = skillUsageProjectionDefinition.init(header, SessionLogOffset(0))
    for (let i = 0; i < 70; i += 1) {
      state = skillUsageProjectionDefinition.apply(state, toolCallEvent(i, i + 1, 'skill', `{"name":"skill-${i}"}`))
    }
    expect(Object.keys(state.pendingCalls ?? {})).toHaveLength(64)
    expect(state.pendingCalls?.['call-0']).toBeUndefined()
    expect(state.pendingCalls?.['call-69']).toBe('skill-69')

    state = skillUsageProjectionDefinition.init(header, SessionLogOffset(0))
    for (let i = 0; i < 256; i += 1) {
      state = skillUsageProjectionDefinition.apply(state, userMessageEvent(i, 100, {
        kind: 'skill-invocation', name: `z-${String(i).padStart(3, '0')}`, form: 'instructions',
      }))
    }
    state = skillUsageProjectionDefinition.apply(state, userMessageEvent(300, 100, {
      kind: 'skill-invocation', name: 'a-oldest', form: 'instructions',
    }))
    state = skillUsageProjectionDefinition.apply(state, userMessageEvent(301, 200, {
      kind: 'skill-invocation', name: 'newer-skill', form: 'instructions',
    }))
    expect(Object.keys(state.skills)).toHaveLength(256)
    expect(state.skills['a-oldest']).toBeUndefined()
    expect(state.skills['newer-skill']).toBeDefined()
  })

  it('stays host-only in snapshots and satisfies usable, missing, and incompatible checkpoint replay', async () => {
    const { sessions, projections, handle } = await mountSessionHarness()
    const session = sessions.create('proj-replay' as SessionId)

    session.append('turn/start', { turn: 1 })
    session.append('user/message', {
      role: 'user',
      id: 'm1' as MessageId,
      content: [{ type: 'text', text: '/alpha' }],
      source: { kind: 'skill-invocation', name: 'alpha', form: 'instructions' },
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'c1' as CallId, name: 'skill', arguments: '{"name":"beta"}',
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 'tr1' as MessageId,
        toolCallId: 'c1' as CallId,
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'c1' as CallId },
      },
    }, { surfaceOp: 'append' })

    // Host-only: omitted from client wire snapshot values.
    expect(projections.snapshot(session).values).toEqual({})

    const midCheckpoint = projections.checkpoint(session)
    expect(midCheckpoint.skillUsage?.ver).toBe(1)

    session.append('tool/call', {
      turn: 1, step: 2, callId: 'c2' as CallId, name: 'skill', arguments: '{"name":"alpha"}',
    })
    session.append('tool/result', {
      turn: 1,
      step: 2,
      message: {
        role: 'tool',
        id: 'tr2' as MessageId,
        toolCallId: 'c2' as CallId,
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'c2' as CallId },
      },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const fullEvents = session.snapshotEvents()
    const expectedState = handle.stateOf(session)
    expect(expectedState.skills.alpha?.modelCount).toBe(1)
    expect(expectedState.skills.alpha?.manualCount).toBe(1)
    expect(expectedState.skills.beta?.modelCount).toBe(1)

    // 1. Usable checkpoint + suffix replay matches full replay.
    const floor = projections.restoreFloor(midCheckpoint)!
    const suffix = fullEvents.slice(floor)
    const fromUsable = projections.restore(midCheckpoint, suffix, floor, session.header, SessionLogOffset(0))
    expect(fromUsable.checkpoint.skillUsage?.val).toEqual(expectedState)
    expect(fromUsable.snapshot.values).toEqual({})

    // 2. Missing checkpoint refolds from seq 0 identically.
    const fromMissing = projections.restore({}, fullEvents, SessionLogOffset(0), session.header, SessionLogOffset(0))
    expect(fromMissing.checkpoint.skillUsage?.val).toEqual(expectedState)

    // 3. Incompatible checkpoint version discards row and refolds from seq 0 identically.
    const badCheckpoint = { skillUsage: { ver: 99, seq: midCheckpoint.skillUsage!.seq, val: { bad: true } } }
    const fromIncompatible = projections.restore(
      badCheckpoint, fullEvents, SessionLogOffset(0), session.header, SessionLogOffset(0),
    )
    expect(fromIncompatible.checkpoint.skillUsage?.val).toEqual(expectedState)

    // 4. Incompatible checkpoint with non-zero baseSeq throws loudly.
    expect(() => projections.restore(
      badCheckpoint, suffix, SessionLogOffset(1), session.header, SessionLogOffset(0),
    )).toThrow()

    await handle.dispose()
  })
})
