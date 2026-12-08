/** Scoped read-only MCP discovery for host adapters; execution stays in the tool registry. @module */

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { NamedEntries, ScopedLayers, type ScopeLayer } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition, ToolsService } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { McpCatalogGeneration, McpCatalogSource } from './catalog-source.ts'
import { McpToolSearch, type McpToolSearchPage } from './tool-search.ts'

export type { McpToolSearchPage } from './tool-search.ts'

/** Complete schema-response budget for an optional catalog consumer. */
export interface McpCatalogConfig {
  maxSchemaBytes: number
}

/** One server whose tool metadata is visible to the calling Agent. */
export interface McpCatalogServer {
  name: string
  toolLoading: 'eager' | 'on-demand' | 'search'
  toolCount: number
}

/** Literal search options; continuations retain the published generation and query. */
export interface McpCatalogSearch {
  query?: string
  cursor?: string
}

/** Detached JSON metadata, without execution callbacks, transport settings, or credentials. */
export interface McpCatalogToolSchema {
  name: string
  publicName: string
  description: string
  inputSchema: JsonValue
  /** Schema of the canonical Harness result, including MCP content and structuredContent. */
  outputSchema: JsonValue
}

/** Catalog failures that consumers can report without reflecting supplied names or queries. */
export type McpCatalogErrorCode = 'MCP_CATALOG_UNAVAILABLE' | 'MCP_CATALOG_TOOL_UNAVAILABLE' | 'MCP_CATALOG_SCHEMA_TOO_LARGE'

/** A metadata lookup failed without loading or executing any tool. */
export class McpCatalogError extends HarnessError {
  override readonly code: McpCatalogErrorCode

  constructor(message: string, code: McpCatalogErrorCode) {
    super(message, code)
    this.code = code
  }
}

class CatalogLayer implements ScopeLayer {
  readonly servers = new NamedEntries<McpCatalogSource>(() => new Error('MCP catalog server is already registered in this scope'))
  isEmpty(): boolean { return this.servers.isEmpty() }
}

interface CatalogView {
  generation: McpCatalogGeneration
  tools: ReadonlyMap<string, ToolDefinition>
  search: McpToolSearch
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Agent-scoped metadata from connected MCP clients; no execution authority. */
    mcpToolDirectory: McpToolDirectory
  }
}

/**
 * Optional metadata service. Deferred catalogs follow their exact discovery
 * entry's visibility; eager catalogs contain only the Agent's current entries.
 * A PTC root exposes no MCP entries, so this service reveals none of its bindings.
 */
export class McpToolDirectory extends Service {
  static inject = ['tools']
  static Config = z.object({
    maxSchemaBytes: z.natural().min(256).max(16_777_216).default(262_144),
  }) as z<Partial<McpCatalogConfig>, McpCatalogConfig>

  private readonly layers = new ScopedLayers(() => new CatalogLayer(), () => {})
  private readonly views = new WeakMap<McpCatalogSource, WeakMap<Agent, CatalogView>>()
  private readonly tools: ToolsService
  private stopped = false

  constructor(ctx: Context, private readonly config: McpCatalogConfig) {
    super(ctx, 'mcpToolDirectory')
    this.tools = ctx.tools
    ctx.effect(() => () => { this.stopped = true }, 'mcpToolDirectory.lifetime')
  }

  /**
   * Contribute a client's producer state for that client's scope and lifetime.
   * @param server - Configured server identity.
   * @param source - Connection-owned definitions, never returned to consumers.
   * @returns The exact registration disposer.
   * @internal MCP clients own publication; consumers use the read methods below.
   */
  register(server: string, source: McpCatalogSource): () => void {
    this.assertAvailable()
    return this.layers.effect(this.ctx, layer => layer.servers.insert(server, source), { label: 'mcpToolDirectory.register()' })
  }

  /**
   * List server identities without transport settings or network requests.
   * @param agent - Exact caller whose tool scope determines visibility.
   * @returns Servers in name order; disconnected or hidden catalogs are absent.
   * @throws McpCatalogError after this service is disposed.
   */
  servers(agent: Agent): McpCatalogServer[] {
    this.assertAvailable()
    return [...this.layers.merge(agent, layer => layer.servers)].flatMap(([name, source]) => {
      const view = this.view(source, agent)
      return view === undefined ? [] : [{ name, toolLoading: source.toolLoading, toolCount: view.tools.size }]
    }).sort((left, right) => left.name < right.name ? -1 : 1)
  }

  /**
   * Search the caller-visible generation using the server's existing page budgets.
   * @param agent - Exact calling Agent.
   * @param server - Configured server identity.
   * @param options - Literal query and optional continuation; omission lists tools.
   * @returns A detached, bounded search page without schemas or loaded tools.
   * @throws McpCatalogError for an unavailable catalog; McpToolSearchError for an invalid cursor or oversized item.
   */
  search(agent: Agent, server: string, options: McpCatalogSearch = {}): McpToolSearchPage {
    return this.requireView(agent, server).search.search(options.query, options.cursor)
  }

  /**
   * Read one full schema without adding it to the model's tool list.
   * @param agent - Exact calling Agent.
   * @param server - Configured server identity.
   * @param rawName - Literal name from a catalog page.
   * @returns Detached metadata including the canonical public name and result schema.
   * @throws McpCatalogError for an unavailable tool or a complete response exceeding maxSchemaBytes.
   */
  schema(agent: Agent, server: string, rawName: string): McpCatalogToolSchema {
    const definition = this.requireView(agent, server).tools.get(rawName)
    if (definition === undefined) throw new McpCatalogError('MCP tool metadata is unavailable; search the current catalog again.', 'MCP_CATALOG_TOOL_UNAVAILABLE')
    const result: McpCatalogToolSchema = {
      name: rawName, publicName: definition.name, description: definition.description,
      inputSchema: snapshotJsonValue(definition.parameters) as JsonValue,
      outputSchema: snapshotJsonValue(definition.output.schema) as JsonValue,
    }
    if (Buffer.byteLength(JSON.stringify(result)) > this.config.maxSchemaBytes) {
      throw new McpCatalogError('MCP tool schema exceeds maxSchemaBytes; increase the catalog schema budget before reading it.', 'MCP_CATALOG_SCHEMA_TOO_LARGE')
    }
    return result
  }

  /**
   * Resolve a loaded tool by exact current definition identity, without granting execution.
   * @param agent - Exact calling Agent.
   * @param server - Configured server identity.
   * @param rawName - Original MCP tool name.
   * @returns Its public name only while this Agent's registry resolves that same definition; otherwise undefined.
   * @throws McpCatalogError after this service is disposed. Callers must re-resolve through the original execution pipeline.
   */
  loadedToolName(agent: Agent, server: string, rawName: string): string | undefined {
    this.assertAvailable()
    const source = this.layers.merge(agent, layer => layer.servers).get(server)
    const definition = source === undefined ? undefined : this.view(source, agent)?.tools.get(rawName)
    return definition !== undefined && this.tools.get(definition.name, agent) === definition ? definition.name : undefined
  }

  private assertAvailable(): void {
    if (this.stopped) throw new McpCatalogError('MCP catalog is unavailable; load its provider before reading metadata.', 'MCP_CATALOG_UNAVAILABLE')
  }

  private requireView(agent: Agent, server: string): CatalogView {
    this.assertAvailable()
    const source = this.layers.merge(agent, layer => layer.servers).get(server)
    const view = source === undefined ? undefined : this.view(source, agent)
    if (view === undefined) throw new McpCatalogError('MCP catalog is unavailable in this agent\'s tool scope; reconnect or select an available server.', 'MCP_CATALOG_UNAVAILABLE')
    return view
  }

  private view(source: McpCatalogSource, agent: Agent): CatalogView | undefined {
    const generation = source.current()
    if (generation === undefined) return undefined
    const { discovery } = generation
    if (discovery !== undefined && this.tools.get(discovery.name, agent) !== discovery) return undefined
    const visible = discovery === undefined
      ? new Map([...generation.tools].filter(([_rawName, tool]) => this.tools.get(tool.name, agent) === tool))
      : generation.tools
    if (discovery === undefined && visible.size === 0) return undefined
    let agents = this.views.get(source)
    if (agents === undefined) this.views.set(source, agents = new WeakMap())
    const previous = agents.get(agent)
    if (previous === undefined || previous.generation !== generation || previous.tools.size !== visible.size
      || [...visible].some(([name, tool]) => previous.tools.get(name) !== tool)) {
      const search = new McpToolSearch(source.searchOptions)
      search.publish(visible)
      const view = { generation, tools: visible, search }
      agents.set(agent, view)
      return view
    }
    return previous
  }
}
