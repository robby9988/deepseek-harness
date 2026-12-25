/**
 * Static-schema model tools (`memory_search`, `memory_read`, `memory_write`, `memory_delete`).
 *
 * @module @deepseek-ai/dsh-tool-memory/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { MemoryError, MemoryId, type MemoryEntry } from '@deepseek-ai/dsh-memory'

const SCOPE_ENUM = ['user', 'project'] as const
const KIND_ENUM = ['user', 'feedback', 'project', 'reference'] as const
const DELETE_MODE_ENUM = ['archive', 'delete'] as const

const ENTRY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    scope: { type: 'string', enum: SCOPE_ENUM, required: true },
    workspaceKey: { type: 'string' },
    kind: { type: 'string', enum: KIND_ENUM, required: true },
    state: { type: 'string', required: true },
    origin: { type: 'string', required: true },
    title: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    content: { type: 'string', required: true },
    pinned: { type: 'boolean', required: true },
    hitCount: { type: 'integer', required: true },
    staleReason: { type: 'string' },
  },
} as const

/** Project a `MemoryEntry` into the compact canonical JSON payload returned by tools. */
function serializeEntryValue(entry: MemoryEntry): {
  id: string
  scope: 'user' | 'project'
  workspaceKey?: string
  kind: 'user' | 'feedback' | 'project' | 'reference'
  state: string
  origin: string
  title: string
  summary: string
  content: string
  pinned: boolean
  hitCount: number
  staleReason?: string
} {
  return {
    id: entry.id,
    scope: entry.scope,
    ...(entry.workspaceKey === undefined ? {} : { workspaceKey: entry.workspaceKey }),
    kind: entry.kind,
    state: entry.state,
    origin: entry.origin,
    title: entry.title,
    summary: entry.summary,
    content: entry.content,
    pinned: entry.pinned,
    hitCount: entry.hitCount,
    ...(entry.staleReason === undefined ? {} : { staleReason: entry.staleReason }),
  }
}

/** Resolve the effective working directory for a tool call. */
function resolveCallCwd(ctx: Context, agent: { session: Parameters<Context['workingDirectory']['get']>[0] } | undefined): string {
  return agent === undefined ? process.cwd() : ctx.workingDirectory.get(agent.session)
}

/** Assert that a project-scoped entry belongs to the caller's active workspace. */
async function assertWorkspaceAccess(
  ctx: Context,
  entry: MemoryEntry,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (entry.scope !== 'project' || entry.workspaceKey === undefined) return
  const resolved = await ctx.memory.resolveWorkspace(cwd, signal)
  if (entry.workspaceKey !== resolved.workspaceKey) {
    throw new MemoryError(`memory entry not found: ${entry.id}`, 'MEMORY_NOT_FOUND')
  }
}

/**
 * Construct the four static-schema model-facing memory tools.
 * @param ctx - plugin context supplying `ctx.memory` and `ctx.workingDirectory`.
 * @param maxSearchResults - hard ceiling applied to `memory_search` limits.
 * @param onMutate - optional callback invoked when `memory_write` or `memory_delete` mutates storage.
 * @returns tool definitions ready for `ctx.tools.register()`.
 */
export function createMemoryTools(
  ctx: Context,
  maxSearchResults: number,
  onMutate?: () => void,
): ToolDefinition[] {
  const searchTool = defineTool({
    name: 'memory_search',
    description: 'Search persistent user and project memories by keywords, scope, kind, and lifecycle state.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords to match across titles, summaries, and bodies.' },
      scope: { type: 'string', enum: SCOPE_ENUM, description: 'Optional scope filter (`user` or `project`).' },
      kind: { type: 'string', enum: KIND_ENUM, description: 'Optional category filter.' },
      includeArchived: { type: 'boolean', description: 'Include archived memories (default false).' },
      includeCandidates: { type: 'boolean', description: 'Include unpromoted candidate memories (default false).' },
      limit: { type: 'integer', description: `Maximum number of hits (capped at ${String(maxSearchResults)}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                score: { type: 'number', required: true },
                entry: { ...ENTRY_OUTPUT_SCHEMA, required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.hits.length === 0) return [{ type: 'text', text: 'No matching memories found.' }]
        const lines = value.hits.map(hit =>
          `- [${hit.entry.kind}] ${hit.entry.title} (id: ${hit.entry.id}, state: ${hit.entry.state}, score: ${String(hit.score)}): ${hit.entry.summary}`,
        )
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const cwd = resolveCallCwd(ctx, exec.agent)
      const effectiveLimit = args.limit === undefined
        ? maxSearchResults
        : Math.max(1, Math.min(args.limit, maxSearchResults))
      const hits = await ctx.memory.search({
        query: args.query,
        cwd,
        ...(args.scope === undefined ? {} : { scope: args.scope }),
        ...(args.kind === undefined ? {} : { kind: args.kind }),
        ...(args.includeArchived === undefined ? {} : { includeArchived: args.includeArchived }),
        ...(args.includeCandidates === undefined ? {} : { includeCandidates: args.includeCandidates }),
        limit: effectiveLimit,
        recordHit: true,
      }, exec.signal)
      return {
        hits: hits.map(hit => ({ score: hit.score, entry: serializeEntryValue(hit.entry) })),
      }
    },
  })

  const readTool = defineTool({
    name: 'memory_read',
    description: 'Read the full Markdown body and metadata of one persistent memory entry by id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Exact memory entry id.' },
    },
    output: {
      schema: ENTRY_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `[${value.kind}] ${value.title} (id: ${value.id}, scope: ${value.scope}, state: ${value.state})\n${value.content}`,
      }],
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const cwd = resolveCallCwd(ctx, exec.agent)
      const entry = await ctx.memory.get(MemoryId(args.id), { recordHit: false }, exec.signal)
      if (entry === undefined) {
        throw new MemoryError(`memory entry not found: ${args.id}`, 'MEMORY_NOT_FOUND')
      }
      await assertWorkspaceAccess(ctx, entry, cwd, exec.signal)
      const recorded = await ctx.memory.get(MemoryId(args.id), { recordHit: true }, exec.signal)
      /* v8 ignore next -- entry was just verified present under the same turn */
      return serializeEntryValue(recorded ?? entry)
    },
  })

  const writeTool = defineTool({
    name: 'memory_write',
    description: 'Create or update a durable user or project memory. Avoid transient errors, ports, or session progress notes.',
    parameters: {
      scope: { type: 'string', enum: SCOPE_ENUM, required: true, description: '`user` for cross-project facts or `project` for repository facts.' },
      kind: { type: 'string', enum: KIND_ENUM, required: true, description: 'Semantic category (`user`, `feedback`, `project`, or `reference`).' },
      title: { type: 'string', required: true, description: 'Concise single-line title (deduplicates within scope).' },
      summary: { type: 'string', required: true, description: 'One-line summary rendered in MEMORY.md.' },
      content: { type: 'string', required: true, description: 'Full durable Markdown body (at least 16 characters).' },
      verifiedPaths: { type: 'array', items: { type: 'string' }, description: 'Optional file paths to monitor for drift.' },
      pinned: { type: 'boolean', description: 'Pin in MEMORY.md and exempt from decay.' },
      id: { type: 'string', description: 'Optional existing entry id to update in place.' },
    },
    output: {
      schema: ENTRY_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `Saved memory ${value.id} (${value.scope}/${value.kind}, state: ${value.state}): ${value.title}`,
      }],
    },
    execute: async (args, exec) => {
      const cwd = resolveCallCwd(ctx, exec.agent)
      const entry = await ctx.memory.write({
        ...(args.id === undefined ? {} : { id: MemoryId(args.id) }),
        scope: args.scope,
        cwd,
        kind: args.kind,
        title: args.title,
        summary: args.summary,
        content: args.content,
        ...(args.pinned === undefined ? {} : { pinned: args.pinned }),
        ...(args.verifiedPaths === undefined ? {} : { verifiedPaths: args.verifiedPaths }),
        ...(exec.agent === undefined ? {} : { sourceSessionId: exec.agent.session.id }),
      }, exec.signal)
      onMutate?.()
      return serializeEntryValue(entry)
    },
  })

  const deleteTool = defineTool({
    name: 'memory_delete',
    description: 'Archive (default) or permanently delete a persistent memory entry by id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Exact memory entry id.' },
      mode: { type: 'string', enum: DELETE_MODE_ENUM, description: '`archive` (default) or `delete`.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          mode: { type: 'string', enum: DELETE_MODE_ENUM, required: true },
          ok: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${value.mode === 'archive' ? 'Archived' : 'Deleted'} memory ${value.id}.`
          : `Memory ${value.id} was not found.`,
      }],
    },
    execute: async (args, exec) => {
      const cwd = resolveCallCwd(ctx, exec.agent)
      const mode = args.mode ?? 'archive'
      const targetId = MemoryId(args.id)
      const existing = await ctx.memory.get(targetId, { recordHit: false }, exec.signal)
      if (existing === undefined) {
        return { id: args.id, mode, ok: false }
      }
      await assertWorkspaceAccess(ctx, existing, cwd, exec.signal)
      if (mode === 'delete') {
        const deleted = await ctx.memory.delete(targetId, exec.signal)
        /* v8 ignore else -- delete of verified entry normally returns true */
        if (deleted) onMutate?.()
        return { id: args.id, mode, ok: deleted }
      }
      await ctx.memory.archive(targetId, exec.signal)
      onMutate?.()
      return { id: args.id, mode, ok: true }
    },
  })

  return [searchTool, readTool, writeTool, deleteTool]
}
