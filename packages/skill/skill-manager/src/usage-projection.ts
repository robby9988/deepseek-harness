/**
 * Host-only `skillUsage` Session Projection unit.
 *
 * Counts model-initiated `skill` tool calls and explicit human `/skill`
 * invocations per session without adding any wire view or modifying
 * `SessionProjectionMap`.
 * @module @deepseek-ai/dsh-skill-manager/usage-projection
 */

import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { isSkillName } from '@deepseek-ai/dsh-skill'

/** Usage counters accumulated for one validated kebab-case skill name within a session. */
export interface SkillUsageEntry {
  /** Count of model-initiated `skill` tool calls targeting this skill name. */
  readonly modelCount: number
  /** Count of explicit human `/skill` invocations targeting this skill name. */
  readonly manualCount: number
  /** Latest Unix epoch ms when this skill was invoked in this session. */
  readonly lastUsedAt: number
}

/** Maximum distinct skill names tracked per session. */
export const MAX_SKILLS_PER_SESSION = 256

/** Maximum in-flight `skill` tool calls retained awaiting their `tool/result`. */
const MAX_PENDING_SKILL_CALLS = 64

/** Host-only projection state holding per-skill invocation counters for one session. */
export interface SkillUsageProjectionState {
  /** Per-skill usage counters keyed by validated kebab-case skill name. */
  readonly skills: Readonly<Record<string, SkillUsageEntry>>
  /** Pending `skill` tool call ids mapped to their requested skill name until `tool/result` arrives. */
  readonly pendingCalls?: Readonly<Record<string, string>> | undefined
}

/** Strict Zod schema for one per-skill usage counter record. */
export const skillUsageEntrySchema = z.object({
  modelCount: z.number().int().nonnegative(),
  manualCount: z.number().int().nonnegative(),
  lastUsedAt: z.number().nonnegative(),
}).strict()

/** Strict Zod schema validating persisted `skillUsage` projection state. */
export const skillUsageProjectionStateSchema = z.object({
  skills: z.record(z.string(), skillUsageEntrySchema),
  pendingCalls: z.record(z.string(), z.string()).optional(),
}).strict()

/** Shared immutable empty state returned by {@link skillUsageProjectionDefinition.init}. */
const EMPTY_SKILL_USAGE_STATE: SkillUsageProjectionState = Object.freeze({
  skills: Object.freeze({}),
})

/**
 * Parse a `tool/call` event's JSON `arguments` string and return its validated skill name.
 * @param rawArguments - Raw JSON arguments string recorded on the `tool/call` event.
 * @returns The validated kebab-case skill name, or `undefined` when malformed or missing.
 */
function extractModelSkillName(rawArguments: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch (error) {
    // Malformed model-generated tool JSON carries no usable skill invocation.
    void error
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const name = (parsed as { name?: unknown }).name
  return typeof name === 'string' && isSkillName(name) ? name : undefined
}

/**
 * Build a state object keeping `pendingCalls` omitted when empty.
 * @param skills - Per-skill usage map.
 * @param pendingCalls - Remaining pending call map, if any.
 * @returns A fresh immutable projection state object.
 */
function buildState(
  skills: Readonly<Record<string, SkillUsageEntry>>,
  pendingCalls?: Readonly<Record<string, string>>,
): SkillUsageProjectionState {
  if (pendingCalls === undefined || Object.keys(pendingCalls).length === 0) {
    return { skills }
  }
  return { skills, pendingCalls }
}

/**
 * Return a new projection state with the named skill counter incremented, capped at {@link MAX_SKILLS_PER_SESSION}.
 * @param state - Prior projection state for the session.
 * @param name - Validated kebab-case skill name.
 * @param kind - Whether the invocation originated from the model tool or a human `/skill` gesture.
 * @param eventTime - Unix epoch ms recorded on the committed event.
 * @param pendingCalls - Updated pending call map after consuming a `tool/result`, or `state.pendingCalls`.
 * @returns A fresh immutable projection state object.
 */
function incrementSkillUsage(
  state: SkillUsageProjectionState,
  name: string,
  kind: 'model' | 'manual',
  eventTime: number,
  pendingCalls: Readonly<Record<string, string>> | undefined = state.pendingCalls,
): SkillUsageProjectionState {
  const prev = state.skills[name]
  let baseSkills: Record<string, SkillUsageEntry> = { ...state.skills }
  if (prev === undefined) {
    const keys = Object.keys(baseSkills)
    if (keys.length >= MAX_SKILLS_PER_SESSION) {
      let evictKey = keys[0] as string
      let evictTime = (baseSkills[evictKey] as SkillUsageEntry).lastUsedAt
      for (const candidate of keys.slice(1)) {
        const candidateTime = (baseSkills[candidate] as SkillUsageEntry).lastUsedAt
        if (candidateTime < evictTime || (candidateTime === evictTime && candidate < evictKey)) {
          evictKey = candidate
          evictTime = candidateTime
        }
      }
      baseSkills = Object.fromEntries(Object.entries(baseSkills).filter(([key]) => key !== evictKey))
    }
  }
  const entry: SkillUsageEntry = {
    modelCount: (prev?.modelCount ?? 0) + (kind === 'model' ? 1 : 0),
    manualCount: (prev?.manualCount ?? 0) + (kind === 'manual' ? 1 : 0),
    lastUsedAt: Math.max(prev?.lastUsedAt ?? 0, eventTime, 0),
  }
  baseSkills[name] = entry
  return buildState(baseSkills, pendingCalls)
}

/**
 * Fold one committed session event into a `SkillUsageProjectionState`.
 * @param state - Current state covering all prior events.
 * @param event - Next committed session event.
 * @returns The next state, or the exact same `state` reference when unrelated.
 */
function applySkillUsageEvent(
  state: SkillUsageProjectionState,
  event: SessionEvent,
): SkillUsageProjectionState {
  if (event.type === 'user/message') {
    const source = event.data.source as { readonly kind: string; readonly name?: unknown }
    if (source.kind !== 'skill-invocation' || typeof source.name !== 'string' || !isSkillName(source.name)) {
      return state
    }
    return incrementSkillUsage(state, source.name, 'manual', event.time)
  }
  if (event.type === 'tool/call') {
    if (event.data.name !== 'skill') return state
    const name = extractModelSkillName(event.data.arguments)
    if (name === undefined) return state
    const callId = String(event.data.callId)
    const entries = Object.entries(state.pendingCalls ?? {}).filter(([key]) => key !== callId)
    entries.push([callId, name])
    const bounded = entries.length > MAX_PENDING_SKILL_CALLS
      ? entries.slice(entries.length - MAX_PENDING_SKILL_CALLS)
      : entries
    return buildState(state.skills, Object.fromEntries(bounded))
  }
  if (event.type === 'tool/result') {
    const pending = state.pendingCalls
    if (pending === undefined) return state
    const callId = String(event.data.message.source.callId)
    const skillName = pending[callId]
    if (skillName === undefined) return state
    const nextPending = Object.fromEntries(Object.entries(pending).filter(([key]) => key !== callId))
    if (event.data.message.isError === true) {
      return buildState(state.skills, nextPending)
    }
    return incrementSkillUsage(state, skillName, 'model', event.time, nextPending)
  }
  return state
}

/** Host-only Session Projection unit tracking per-session model and manual skill invocations. */
export const skillUsageProjectionDefinition: ProjectionDefinition<'skillUsage', SkillUsageProjectionState> = {
  key: 'skillUsage',
  stateSchema: skillUsageProjectionStateSchema,
  stateVersion: 1,
  init: () => EMPTY_SKILL_USAGE_STATE,
  apply: applySkillUsageEvent,
}
