/**
 * Human-facing `/memory` slash command plugin for inspecting, pinning,
 * promoting, archiving, deleting, and auditing persistent memories.
 *
 * @module @deepseek-ai/dsh-command-memory
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-working-directory'
import { MemoryId, type MemoryEntry, type MemoryState } from '@deepseek-ai/dsh-memory'

/** Cordis plugin name. */
export const name = 'command-memory'

/** Services required before this plugin activates. */
export const inject = ['commands', 'memory', 'workingDirectory']

const VALID_LIST_STATES: readonly (MemoryState | 'all')[] = ['active', 'candidate', 'stale', 'archived', 'all']

const USAGE_TEXT = [
  'Usage: /memory [subcommand]',
  '  status | (empty)                            Show workspace memory dashboard',
  '  list [active|candidate|stale|archived|all]  List memories by lifecycle state',
  '  show <id>                                   Show full entry details (no hit increment)',
  '  pin <id> | unpin <id>                       Pin or unpin an entry in MEMORY.md',
  '  promote <id>                                Promote an entry to active',
  '  archive <id>                                Archive an entry',
  '  delete <id>                                 Permanently delete an entry',
  '  maintain                                    Run disk reconciliation, drift, and decay audit',
].join('\n')

/** Format a concise single-line summary for list and dashboard views. */
function formatEntryLine(entry: MemoryEntry): string {
  const badges: string[] = []
  if (entry.pinned) badges.push('[pin]')
  if (entry.origin === 'auto-high') badges.push('[auto]')
  if (entry.state === 'stale') badges.push(`[stale: ${entry.staleReason ?? 'unverified'}]`)
  const badgeText = badges.length === 0 ? '' : ` ${badges.join(' ')}`
  return `- ${entry.id} [${entry.scope}/${entry.kind}/${entry.state}]${badgeText} hits=${String(entry.hitCount)} ${entry.title}: ${entry.summary}`
}

/**
 * Register the `/memory` command handler on `ctx.commands`.
 * @param ctx - plugin context supplying `commands`, `memory`, and `workingDirectory`.
 */
export function apply(ctx: Context): void {
  ctx.commands.register({
    name: 'memory',
    description: 'Inspect, promote, pin, archive, delete, and audit persistent memories',
    input: { hint: '[list|show|pin|unpin|promote|archive|delete|maintain] ...' },
    handler: async ({ agent, rawInput, signal }): Promise<CommandResult> => {
      const tokens = rawInput.trim().split(/\s+/).filter(Boolean)
      const subcommand = (tokens[0] ?? 'status').toLowerCase()
      const arg = tokens[1]

      try {
        const cwd = await ctx.workingDirectory.ensure(agent, signal)

        if (subcommand === 'status') {
          const snap = await ctx.memory.dashboard(cwd, signal)
          const lines = [
            `Workspace: ${snap.workspaceKey} (${snap.projectRoot})`,
            `Counts: active=${String(snap.counts.active)}, candidate=${String(snap.counts.candidate)}, stale=${String(snap.counts.stale)}, archived=${String(snap.counts.archived)} | baseline=${String(snap.baselineBytes)} bytes`,
          ]
          const activeEntries = snap.entries.filter(entry => entry.state === 'active' || entry.state === 'stale').slice(0, 10)
          if (activeEntries.length > 0) {
            lines.push('', 'Active / Stale:', ...activeEntries.map(formatEntryLine))
          }
          const candidateEntries = snap.entries.filter(entry => entry.state === 'candidate').slice(0, 10)
          if (candidateEntries.length > 0) {
            lines.push('', 'Candidates:', ...candidateEntries.map(formatEntryLine))
          }
          return { kind: 'success', text: lines.join('\n') }
        }

        if (subcommand === 'list') {
          const stateRaw = (arg ?? 'all').toLowerCase()
          if (!(VALID_LIST_STATES as readonly string[]).includes(stateRaw)) {
            return { kind: 'error', text: `Unknown state "${stateRaw}". Expected one of: ${VALID_LIST_STATES.join(', ')}\n\n${USAGE_TEXT}` }
          }
          const entries = await ctx.memory.list({ cwd, state: stateRaw as MemoryState | 'all' }, signal)
          if (entries.length === 0) {
            return { kind: 'success', text: `No memories found (state=${stateRaw}).` }
          }
          return { kind: 'success', text: entries.map(formatEntryLine).join('\n') }
        }

        if (subcommand === 'maintain') {
          const report = await ctx.memory.maintain(cwd, signal)
          const lines = [
            `Maintenance complete for ${report.workspaceKey} (checked=${String(report.checkedCount)})`,
            `Reconciled from disk: ${report.reconciledFromDisk.length === 0 ? 'none' : report.reconciledFromDisk.join(', ')}`,
            `Marked stale: ${report.markedStale.length === 0 ? 'none' : report.markedStale.join(', ')}`,
            `Archived by decay: ${report.archivedByDecay.length === 0 ? 'none' : report.archivedByDecay.join(', ')}`,
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (subcommand === 'show' || subcommand === 'pin' || subcommand === 'unpin' || subcommand === 'promote' || subcommand === 'archive' || subcommand === 'delete') {
          if (arg === undefined || arg.length === 0) {
            return { kind: 'error', text: `Subcommand "${subcommand}" requires a memory <id>.\n\n${USAGE_TEXT}` }
          }
          const id = MemoryId(arg)
          if (subcommand === 'show') {
            const entry = await ctx.memory.get(id, { recordHit: false }, signal)
            if (entry === undefined) {
              return { kind: 'error', text: `Memory not found: ${id}` }
            }
            const lines = [
              `ID: ${entry.id}`,
              `Scope: ${entry.scope}${entry.workspaceKey === undefined ? '' : ` (${entry.workspaceKey})`}`,
              `Kind: ${entry.kind} | State: ${entry.state} | Origin: ${entry.origin} | Pinned: ${String(entry.pinned)} | Hits: ${String(entry.hitCount)}`,
              `Title: ${entry.title}`,
              `Summary: ${entry.summary}`,
              ...(entry.staleReason === undefined ? [] : [`Stale reason: ${entry.staleReason}`]),
              ...(entry.verifiedPaths.length === 0 ? [] : [`Verified paths: ${entry.verifiedPaths.map(vp => `${vp.path} (exists=${String(vp.exists)})`).join(', ')}`]),
              '',
              entry.content,
            ]
            return { kind: 'success', text: lines.join('\n') }
          }
          if (subcommand === 'pin' || subcommand === 'unpin') {
            const updated = await ctx.memory.setPinned(id, subcommand === 'pin', signal)
            return { kind: 'success', text: `${subcommand === 'pin' ? 'Pinned' : 'Unpinned'} ${updated.id} (${updated.title}).` }
          }
          if (subcommand === 'promote') {
            const updated = await ctx.memory.promote(id, signal)
            return { kind: 'success', text: `Promoted ${updated.id} to active (${updated.title}).` }
          }
          if (subcommand === 'archive') {
            const updated = await ctx.memory.archive(id, signal)
            return { kind: 'success', text: `Archived ${updated.id} (${updated.title}).` }
          }
          const deleted = await ctx.memory.delete(id, signal)
          if (!deleted) {
            return { kind: 'error', text: `Memory not found: ${id}` }
          }
          return { kind: 'success', text: `Deleted ${id}.` }
        }

        return { kind: 'error', text: `Unknown subcommand "${subcommand}".\n\n${USAGE_TEXT}` }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}
