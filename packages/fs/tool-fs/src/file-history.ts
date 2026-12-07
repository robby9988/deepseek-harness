/** Agent-owned recovery history and explicit, policy-checked restoration. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsCheckpointId, FsCheckpointSummary } from '@deepseek-ai/dsh-fs'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import type { FsEscalationArgs, FsSandboxController } from './sandbox.ts'

/** Canonical results retain partial restoration separately from a completed rollback. */
export const fileHistoryOutputSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['listed', 'completed', 'partial'], required: true },
    checkpoint_id: { type: 'string' },
    checkpoints: { type: 'array', required: true, items: {
      type: 'object', additionalProperties: false,
      properties: {
        checkpoint_id: { type: 'string', required: true },
        created_at: { type: 'number', required: true },
        paths: { type: 'array', items: { type: 'string' }, required: true },
        bytes: { type: 'number', required: true },
        state: { type: 'string', enum: ['ready', 'unknown'], required: true },
      },
    } },
    restored_paths: { type: 'array', items: { type: 'string' }, required: true },
    failure: { type: 'object', additionalProperties: false, properties: {
      path: { type: 'string', required: true },
      code: { type: 'string', required: true },
      message: { type: 'string', required: true },
    } },
  },
} as const

/** Serialized history or restoration result consumed by the model and replay. */
export type FileHistoryValue = InferValue<typeof fileHistoryOutputSchema>

interface FileHistoryArgs extends FsEscalationArgs {
  action: 'list' | 'restore'
  checkpoint_id?: string
}

function summaryValue(summary: FsCheckpointSummary): FileHistoryValue['checkpoints'][number] {
  return { checkpoint_id: summary.id, created_at: summary.createdAt, paths: summary.paths, bytes: summary.bytes, state: summary.state }
}

/**
 * Render retained checkpoint identifiers or the exact scope of a restoration.
 * @param value - validated history result, including any partial failure.
 * @returns compact model text without backup contents or private storage paths.
 */
export function renderFileHistory(value: FileHistoryValue): string {
  if (value.status === 'listed') {
    if (value.checkpoints.length === 0) return 'No retained file checkpoints for this agent.'
    return value.checkpoints.map(entry => [
      `${entry.checkpoint_id}: ${entry.state}, ${entry.paths.length} paths, ${entry.bytes} bytes`,
      ...entry.paths.map(path => `- ${path}`),
    ].join('\n')).join('\n')
  }
  const lines = [value.status === 'completed'
    ? `Restored ${value.restored_paths.length} paths from checkpoint ${value.checkpoint_id}.`
    : `Rollback stopped after restoring ${value.restored_paths.length} paths from checkpoint ${value.checkpoint_id}.`]
  lines.push(...value.restored_paths.map(path => `- ${path}`))
  if (value.failure !== undefined) lines.push(`Failed: ${value.failure.path} [${value.failure.code}] ${value.failure.message}`)
  lines.push('Re-read affected files before further edits. A multi-file rollback is not atomic.')
  return lines.join('\n')
}

/**
 * Register history for the current Agent and explicit restoration under the current policy.
 * @param ctx - tool registration and filesystem provider context.
 * @param sandbox - shared per-call escalation and denial mapper.
 */
export function applyFileHistoryTool(ctx: Context, sandbox: FsSandboxController): void {
  ctx.tools.register(defineTool({
    name: 'file_history',
    description: 'List retained checkpoints for this agent, or restore one checkpoint if its files have not changed since the captured operations.',
    guidance: {
      order: 'TOOL_APPLY_PATCH',
      text: 'File writes, edits, and patches retain bounded checkpoints while file history is enabled. '
        + 'Use file_history with action=list to find a checkpoint, then action=restore with its checkpoint_id to undo it. '
        + 'Restoration checks current permissions and rejects conflicting edits; it is not an atomic multi-file transaction. '
        + 'Shell commands and external applications are not captured. Re-read restored files before editing again.',
      retirement: 'The file_history tool is no longer available. Its recovery guidance no longer applies.',
    },
    parameters: {
      action: { type: 'string', enum: ['list', 'restore'], required: true, description: 'List this agent’s retained checkpoints, or restore one.' },
      checkpoint_id: { type: 'string', description: 'Required for restore: an exact identifier returned by file_history action=list.' },
      ...sandbox.escalationModes.length > 0 ? sandbox.schemaFields() : {},
    },
    output: {
      schema: fileHistoryOutputSchema,
      render: (_args, value) => [{ type: 'text', text: renderFileHistory(value) }],
    },
    async execute(args: FileHistoryArgs, exec): Promise<FileHistoryValue> {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('file_history requires a current agent')
      if (!ctx.fs.supportsCheckpoints) throw new ToolContextUnavailableError('file_history requires an enabled filesystem checkpoint provider')
      if (args.action === 'list') {
        if (args.checkpoint_id !== undefined) throw new ToolArgsError(['checkpoint_id is only valid with action=restore'])
        if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
          throw new ToolArgsError(['sandbox_permissions and justification are only valid with action=restore'])
        }
        return { status: 'listed', checkpoints: (await ctx.fs.listCheckpoints(exec.agent)).map(summaryValue), restored_paths: [] }
      }
      if (args.checkpoint_id === undefined || args.checkpoint_id.trim().length === 0) {
        throw new ToolArgsError(['checkpoint_id must be a non-empty identifier returned by action=list'])
      }
      const sandboxPolicy = await sandbox.resolvePolicy('file_history', args, exec)
      try {
        const report = await ctx.fs.rollbackCheckpoint(
          exec.agent, brandString<FsCheckpointId>(args.checkpoint_id), exec.signal, sandboxPolicy,
        )
        return {
          status: report.status, checkpoint_id: args.checkpoint_id, checkpoints: [], restored_paths: report.restoredPaths,
          ...'failure' in report ? { failure: report.failure } : {},
        }
      } catch (error) {
        throw sandbox.mapError(error, sandboxPolicy)
      }
    },
  }))
}
