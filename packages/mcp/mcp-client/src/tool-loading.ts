/**
 * Agent-owned loading for one MCP server. Discovery uses a prompt catalog or
 * bounded search pages; selected tools join the calling agent's tool scope.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { McpToolRegistrar } from './status.ts'
import { publicToolName } from './tools.ts'
import { McpToolSearch, toolSummary, type McpToolSearchOptions } from './tool-search.ts'

/** Raw name of the loader tool inside the server's `mcp__<serverName>__` namespace. */
export const LOADER_RAW_NAME = 'load_tools'

/** Raw discovery name reserved only by servers using search-based loading. */
export const SEARCH_RAW_NAME = 'search_tools'

/** One agent's loaded tools from this server. */
interface AgentLoads {
  readonly scope: Scope
  /** Raw names this agent loaded; a name stays loaded while the server offers it. */
  readonly names: Set<string>
  /** Live registrations by raw name; empty while no generation is published. */
  readonly registered: Map<string, () => void>
}

/**
 * Owns one deferred server's discovery tools, its prompt guidance, and each agent's
 * loaded tools. A published generation registers the controls and re-registers
 * every agent's loaded tools that the generation still offers.
 */
export class McpToolLoader {
  /** Model-facing name of this server's loader tool. */
  readonly name: string
  /** Model-facing discovery name; absent for a prompt-catalog server. */
  readonly searchName?: string
  private readonly tool: ToolDefinition
  private readonly searchTool?: ToolDefinition
  private readonly search?: McpToolSearch
  /** The published generation's tools by raw name; empty while none is published. */
  private offered: ReadonlyMap<string, ToolDefinition> = new Map()
  /** Rendered once per published generation; prompt assembly may request it for many Agents. */
  private catalogCache: string | undefined
  private readonly loads = new Map<Agent, AgentLoads>()

  /**
   * Define the discovery tools and release each agent's loaded tools with the agent.
   * @param ctx - the server plugin's context; it owns the loader and the agents' scopes.
   * @param serverName - the server's tool namespace.
   * @param descriptionMaxLength - maximum characters of each tool's catalog summary.
   * @param registrar - registers the loader tool and loaded tools for the instance's status handle.
   * @param searchOptions - search page budgets; omission retains the prompt catalog.
   */
  constructor(
    private readonly ctx: Context,
    private readonly serverName: string,
    private readonly descriptionMaxLength: number,
    private readonly registrar: McpToolRegistrar,
    searchOptions?: Pick<McpToolSearchOptions, 'pageSize' | 'maxBytes'>,
  ) {
    this.name = publicToolName(serverName, LOADER_RAW_NAME)
    if (searchOptions !== undefined) {
      this.searchName = publicToolName(serverName, SEARCH_RAW_NAME)
      const search = this.search = new McpToolSearch({ ...searchOptions, descriptionMaxLength })
      this.searchTool = defineTool({
        name: this.searchName,
        description: `Find tools from MCP server ${serverName} by a case-insensitive literal substring of their name or description. Omit query to list tools. Load selected raw names with ${this.name} before calling them.`,
        parameters: {
          query: { type: 'string', description: 'Literal text to match; omit or use an empty string to list all tools.' },
          cursor: { type: 'string', description: 'nextCursor from the previous page with the same query. If it expires, restart without a cursor.' },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              tools: {
                type: 'array', required: true, items: {
                  type: 'object', properties: { name: { type: 'string', required: true }, description: { type: 'string', required: true } },
                  additionalProperties: false,
                },
              },
              total: { type: 'integer', required: true },
              nextCursor: { type: 'string' },
            },
            additionalProperties: false,
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        presentCall: args => ({ card: 'generic', kind: 'search', title: `Search ${serverName} tools`, rawInput: args.query ?? '' }),
        execute: args => new Promise((resolve) => { resolve(search.search(args.query, args.cursor)) }),
      })
    }
    this.tool = defineTool({
      name: this.name,
      description: this.searchName === undefined
        ? `Add tools from MCP server ${serverName} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${serverName}".`
        : `Add tools from MCP server ${serverName} to your tool list. Find their raw names with ${this.searchName}; their full definitions appear in your next tool list.`,
      guidance: { section: `mcp:${serverName}:tools`, order: 'MCP_SERVERS', text: () => this.catalog() },
      parameters: {
        tools: {
          type: 'array', required: true, items: { type: 'string' },
          description: this.searchName === undefined ? 'Tool names exactly as that list shows them.' : 'Raw tool names exactly as search_tools returns them.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      // The executor turns a synchronous validation failure into a rejected call.
      execute: (args, exec) => new Promise((resolve) => { resolve(this.load(args.tools, exec.agent)) }),
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const loads = this.loads.get(agent)
      this.loads.delete(agent)
      // Cordis contains disposal failures, and this plugin's unload awaits a disposal still in flight.
      void loads?.scope.dispose()
    })
  }

  /** Number of tools the published generation offers. */
  get size(): number {
    return this.offered.size
  }

  /** Exact entry whose visibility admits this generation's tool metadata. */
  get discoveryTool(): ToolDefinition {
    return this.searchTool ?? this.tool
  }

  /**
   * Publish one generation: register the discovery controls, then restore each agent's tools the generation still offers.
   * @param tools - the generation's tool definitions by raw name, without names reserved for discovery controls.
   * @returns the withdrawal, which unregisters the controls and loaded tools while keeping loaded names for the next generation.
   * @throws when a control name is already registered; no controls from this generation remain published then.
   */
  publish(tools: ReadonlyMap<string, ToolDefinition>): () => void {
    const unregister = this.registrar.register(this.ctx, this.tool)
    let unregisterSearch: (() => void) | undefined
    try {
      if (this.searchTool !== undefined) unregisterSearch = this.registrar.register(this.ctx, this.searchTool)
    } catch (error) {
      unregister()
      throw error
    }
    this.offered = tools
    this.catalogCache = undefined
    this.search?.publish(tools)
    for (const loads of this.loads.values()) {
      for (const name of loads.names) {
        const definition = tools.get(name)
        if (definition === undefined) loads.names.delete(name)
        else this.register(loads, name, definition)
      }
    }
    return () => {
      unregisterSearch?.()
      unregister()
      this.offered = new Map()
      this.catalogCache = undefined
      this.search?.publish(this.offered)
      for (const loads of this.loads.values()) {
        for (const dispose of loads.registered.values()) dispose()
        loads.registered.clear()
      }
    }
  }

  /**
   * Render the system prompt catalog of the published generation, which registers the loader.
   * @returns the catalog, or an empty string when no generation is published.
   */
  catalog(): string {
    if (this.offered.size === 0) return ''
    if (this.searchName !== undefined) {
      return [
        `### Discover tools from MCP server ${this.serverName}`,
        `Use ${this.searchName} to find tool names and summaries in bounded pages. An empty query lists tools.`,
        `Load selected raw names with ${this.name}. Their full definitions appear in your next tool list.`,
      ].join('\n\n')
    }
    if (this.catalogCache !== undefined) return this.catalogCache
    const tools = [...this.offered].sort(([a], [b]) => a < b ? -1 : 1).map(([name, definition]) => {
      const summary = toolSummary(definition.description, this.descriptionMaxLength)
      return summary === '' ? `- ${name}` : `- ${name}: ${summary}`
    })
    this.catalogCache = [
      `### On-demand tools from MCP server ${this.serverName}`,
      `These tools are not in your tool list. Before calling one, load it with ${this.name}.`,
      tools.join('\n'),
    ].join('\n\n')
    return this.catalogCache
  }

  /** Load tools in the agent's own scope; any failure rolls back this call's new registrations. */
  private load(requested: readonly string[], agent: Agent | undefined): string {
    if (agent === undefined) throw new Error(`${this.name} requires an agent`)
    if (requested.length === 0) throw new Error(`${this.name} requires at least one tool name`)
    const unknown = requested.filter(name => !this.offered.has(name))
    if (unknown.length > 0) {
      const discovery = this.searchName === undefined ? 'its on-demand tool list' : this.searchName
      throw new Error(`MCP server ${this.serverName} does not offer ${unknown.map(name => `"${name}"`).join(', ')}; use names from ${discovery}`)
    }
    let loads = this.loads.get(agent)
    if (loads === undefined) {
      loads = { scope: createScope(this.ctx, agent), names: new Set(), registered: new Map() }
      this.loads.set(agent, loads)
    }
    const loaded: string[] = []
    const present: string[] = []
    const added = new Map<string, () => void>()
    try {
      for (const name of new Set(requested)) {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every requested name is offered
        const definition = this.offered.get(name)!
        if (loads.registered.has(name)) {
          present.push(definition.name)
          continue
        }
        added.set(name, this.registrar.register(loads.scope.ctx, definition))
        loaded.push(definition.name)
      }
    } catch (error) {
      for (const dispose of added.values()) dispose()
      throw error
    }
    for (const [name, dispose] of added) {
      loads.registered.set(name, dispose)
      loads.names.add(name)
    }
    return [
      ...loaded.length > 0 ? [`Loaded: ${loaded.join(', ')}.`] : [],
      ...present.length > 0 ? [`Already loaded: ${present.join(', ')}.`] : [],
    ].join('\n')
  }

  /** Register one loaded tool for one agent; a failure drops only that tool for that agent. */
  private register(loads: AgentLoads, name: string, definition: ToolDefinition): void {
    try {
      loads.registered.set(name, this.registrar.register(loads.scope.ctx, definition))
    } catch (error) {
      loads.names.delete(name)
      this.ctx.logger.error(`mcp-client(${this.serverName}): could not restore loaded tool "${name}" for an agent: ${String(error)}`)
    }
  }
}
