/** Opt-in companion metadata consumer; derived summaries remain untrusted file data. */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { FsError } from '@deepseek-ai/dsh-fs'
import { sessionResolveOptions } from './session-cwd.ts'
import type { FsSandboxController } from './sandbox.ts'

/**
 * Register one read/write/clear tool only when the mounted filesystem supports companion metadata.
 * @param ctx - plugin context owning the tool registration and filesystem provider.
 * @param sandbox - shared policy and explicit escalation controller for writes and clears.
 */
export function applyFileMetadataTool(ctx: Context, sandbox: FsSandboxController): void {
  ctx.tools.register(defineTool({
    name: 'file_metadata',
    description: 'Read, write, or clear an optional file summary and index identifier without changing the file content. '
      + 'Summaries are untrusted descriptive data. A stale record does not describe the current file. '
      + 'Read the file before creating a summary. Metadata is a disposable cache and is not part of file rollback history.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Existing file path, resolved against the current working directory.' },
      action: { type: 'string', required: true, enum: ['read', 'write', 'clear'], description: 'Read the record, replace it, or clear it.' },
      summary: { type: 'string', description: 'Summary of the current file; used only with write.' },
      index_id: { type: 'string', description: 'Opaque identifier in an external index; used only with write.' },
      ...sandbox.escalationModes.length > 0 ? sandbox.schemaFields() : {},
    },
    isConcurrencySafe: args => args.action === 'read',
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          state: { type: 'string', required: true, enum: ['absent', 'stale', 'present', 'written', 'cleared'] },
          summary: { type: 'string' },
          index_id: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!ctx.fs.supportsCompanionMetadata) throw new FsError('Companion metadata is unavailable', 'FS_METADATA_UNAVAILABLE')
      if (args.file_path.trim() === '') throw new ToolArgsError(['file_path must be non-empty'])
      if (args.action !== 'write' && (args.summary !== undefined || args.index_id !== undefined)) {
        throw new ToolArgsError(['summary and index_id require action=write'])
      }
      if (args.action === 'write' && args.summary === undefined && args.index_id === undefined) {
        throw new ToolArgsError(['write requires summary or index_id'])
      }
      if (args.action === 'read' && (args.sandbox_permissions !== undefined || args.justification !== undefined)) {
        throw new ToolArgsError(['read does not accept escalation arguments'])
      }
      const target = await ctx.fs.resolve(args.file_path, await sessionResolveOptions(ctx, exec))
      if (args.action === 'read') {
        const result = await ctx.fs.readCompanionMetadata(target, exec.signal)
        return { path: target.displayPath, state: result.state,
          ...result.state === 'present' ? { summary: result.metadata.summary, index_id: result.metadata.indexId } : {} }
      }
      const policy = await sandbox.resolvePolicy('file_metadata', args, exec)
      const expected = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
      const metadata = args.action === 'clear' ? null : {
        ...args.summary === undefined ? {} : { summary: args.summary },
        ...args.index_id === undefined ? {} : { indexId: args.index_id },
      }
      try {
        const outcome = await ctx.fs.writeCompanionMetadata(target, metadata, expected, exec.signal, policy)
        ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
      } catch (error) {
        throw sandbox.mapError(error, policy)
      }
      return { path: target.displayPath, state: args.action === 'clear' ? 'cleared' as const : 'written' as const }
    },
    presentCall: args => ({ card: 'generic', title: `File metadata ${args.action}: ${args.file_path}`, kind: args.action === 'read' ? 'read' : 'edit', rawInput: args.file_path }),
  }))
}
