/**
 * Notion plugin: registers Notion's hosted MCP server with the shared MCP
 * manager for this plugin's lifetime, tells the model to call it the Notion
 * plugin, and shows the account on the Plugins page while the account registry
 * runs. The manager owns connection, OAuth authorization, saved grants, and
 * sign-out; once a grant exists, the server's `mcp__notion__*` tools are
 * listed in the system prompt by default and each agent loads the ones it needs.
 * @module @deepseek-ai/dsh-notion
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-mcp-account'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { COPY } from './locales.ts'

export const name = 'notion'
export const inject = ['mcpManager', 'systemPrompt']

// One shared account per Host: a fixed server name keeps tool names stable and
// a fixed credential key lets a reinstalled plugin reuse its saved grant.
const SERVER_NAME = 'notion'
const CREDENTIAL_KEY = 'mcp-client/notion'
const GUIDANCE = 'Tools named `mcp__notion__*` come from the Notion plugin. In user-facing replies, call it the Notion plugin (Notion 插件 in Chinese), not MCP.'
  + ' If no `mcp__notion__*` tool appears in your tool list, Notion is not connected yet; ask the user to connect it on the Notion plugin page in Plugins.'

/** Notion MCP endpoint and tool loading for the managed server entry. */
export interface Config {
  /** Streamable HTTP MCP endpoint; defaults to Notion's hosted server. */
  url: string
  /**
   * `on-demand` (default) lists a prompt catalog; `search` discovers bounded pages;
   * both load selected tools per agent. `eager` sends all definitions.
   */
  toolLoading: 'eager' | 'on-demand' | 'search'
  /** Optional search page item limit; the MCP client defaults to 20. */
  toolSearchPageSize?: number
  /** Optional complete search page UTF-8 byte limit; the MCP client defaults to 16384. */
  toolSearchMaxBytes?: number
}

/** Runtime configuration schema for the Notion plugin. */
export const Config: z<Partial<Config>, Config> = z.object({
  url: z.string().default('https://mcp.notion.com/mcp'),
  toolLoading: z.union(['eager', 'on-demand', 'search']).default('on-demand'),
  toolSearchPageSize: z.natural().min(1).max(100),
  toolSearchMaxBytes: z.natural().min(256).max(1_048_576),
})

/**
 * Register the Notion server, its naming guidance, and, while the account registry runs, its Plugins page account; all
 * are withdrawn when the plugin unloads.
 * @param ctx - Context carrying the MCP manager and system prompt.
 * @param config - Notion endpoint and tool loading.
 * @throws when another configured or registered server already uses the `notion` name or credential key.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.mcpManager.register(SERVER_NAME, {
    transport: 'streamable-http',
    url: config.url,
    oauth: { credentialKey: CREDENTIAL_KEY },
    toolLoading: config.toolLoading,
    ...config.toolSearchPageSize === undefined ? {} : { toolSearchPageSize: config.toolSearchPageSize },
    ...config.toolSearchMaxBytes === undefined ? {} : { toolSearchMaxBytes: config.toolSearchMaxBytes },
  })
  // Sections at one order sort by name, so `notion` follows every `mcp…` server section.
  ctx.systemPrompt.section({
    name: SERVER_NAME,
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    text: GUIDANCE,
  })
  ctx.inject(['mcpAccounts'], (scope) => {
    scope.effect(() => scope.mcpAccounts.register({ server: SERVER_NAME, packageName: '@deepseek-ai/dsh-notion', copy: COPY }), 'notion: Plugins page account')
  })
}
