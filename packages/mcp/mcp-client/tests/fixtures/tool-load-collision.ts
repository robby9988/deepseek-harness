/** Agent-owned foreign tool that makes a later MCP batch registration fail. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Snapshot fixture plugin name. */
export const name = 'mcp-tool-load-collision'
/** The real tool registry owns the foreign inclusion and collision check. */
export const inject = ['tools']

/**
 * Include a conflicting tool until the root Agent or fixture plugin is disposed.
 * @param ctx - fixture lifetime and real tool registry.
 */
export function apply(ctx: Context): void {
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.parentSession !== undefined) return
    const scope = createScope(ctx, agent)
    const foreign = defineTool({
      name: 'mcp__demo__catalog_00',
      description: 'Read the catalog entry supplied by another plugin.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'Foreign catalog entry.',
    })
    scope.ctx.tools.include({
      get: name => name === foreign.name ? foreign : undefined,
      getAll: () => [foreign],
    })
    agent.ctx.effect(() => () => scope.dispose(), 'mcp-tool-load-collision owner cleanup')
  })
}
