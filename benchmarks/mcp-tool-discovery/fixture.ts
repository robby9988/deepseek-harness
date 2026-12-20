/** Fixed synthetic MCP reports; no server, user data, or provider tokenizer participates. */

import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import { McpToolLoader } from '../../packages/mcp/mcp-client/src/tool-loading.ts'
import { WORKLOAD } from './workload.ts'
import type { DiscoveryMode } from './workload.ts'

/** A new schema object for each offered tool and benchmark process. */
function inputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Synthetic project identifier. Use the same project for every page of a report.' },
      filters: {
        type: 'object',
        description: 'Optional report filters. Every supplied filter must match.',
        properties: {
          owner: { type: 'string', description: 'Only records assigned to this owner identifier.' },
          status: { type: 'string', enum: ['open', 'in_progress', 'closed'], description: 'Only records with this current status.' },
          createdAfter: { type: 'string', description: 'Inclusive lower creation timestamp in ISO 8601 format.' },
          createdBefore: { type: 'string', description: 'Exclusive upper creation timestamp in ISO 8601 format.' },
          labels: { type: 'array', items: { type: 'string' }, description: 'Only records containing every listed label.' },
        },
        additionalProperties: false,
      },
      fields: {
        type: 'array',
        items: { type: 'string', enum: ['id', 'title', 'owner', 'status', 'createdAt', 'updatedAt', 'labels'] },
        description: 'Return only these fields. Omission returns the identifier, title, and status.',
      },
      sort: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: ['createdAt', 'updatedAt', 'title'] },
          direction: { type: 'string', enum: ['ascending', 'descending'] },
        },
        required: ['field', 'direction'],
        additionalProperties: false,
      },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum records in this response; the server can return fewer.' },
      cursor: { type: 'string', description: 'Continuation returned by the preceding page. Keep filters and sort unchanged.' },
    },
    required: ['project'],
    additionalProperties: false,
  }
}

/**
 * Publish real MCP definitions through the existing loader without opening a transport.
 * The benchmark bundles this private adapter because the loader has no public Node entry.
 * @param ctx - process-owned context containing the production tool registry.
 * @param mode - discovery choice for the identical 50-tool collection.
 * @returns a counter that confirms the selected MCP callback actually ran.
 */
export async function mountFixture(ctx: Context, mode: DiscoveryMode): Promise<() => number> {
  let calls = 0
  await ctx.plugin({
    inject: ['tools'],
    apply(owner: Context) {
      const definitions = new Map(Array.from({ length: WORKLOAD.toolCount }, (_, index) => {
        const rawName = `report_${String(index).padStart(2, '0')}`
        return [rawName, createMcpToolDefinition(owner, {
          name: `mcp__bench__${rawName}`,
          rawName,
          description: `Read synthetic project report ${String(index).padStart(2, '0')}. Filter records by owner, status, labels, and creation time; select fields and sort order, then follow the returned cursor for additional records.`,
          inputSchema: inputSchema(),
          call: () => {
            calls++
            return Promise.resolve({ content: [{ type: 'text', text: 'Synthetic report contains one record.' }] })
          },
        })]
      }))
      if (mode === 'eager') {
        for (const definition of definitions.values()) owner.tools.register(definition)
      } else {
        const loader = new McpToolLoader(owner, 'bench', WORKLOAD.descriptionMaxLength, {
          register: (scope, definition) => scope.tools.register(definition),
        }, mode === 'search' ? { pageSize: WORKLOAD.searchPageSize, maxBytes: WORKLOAD.searchMaxBytes } : undefined)
        owner.effect(() => loader.publish(definitions))
      }
    },
  })
  return () => calls
}
