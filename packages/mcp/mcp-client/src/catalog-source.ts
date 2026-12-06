/** Connection-owned tool metadata, withdrawn with the tool-list generation. @module */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { McpToolSearchOptions } from './tool-search.ts'

/** One published tool list and the discovery definition admitting its metadata. */
export interface McpCatalogGeneration {
  readonly tools: ReadonlyMap<string, ToolDefinition>
  readonly discovery?: ToolDefinition
  readonly signal: AbortSignal
}

/** Producer state shared with optional catalog consumers; it contains no connection or configuration secrets. */
export class McpCatalogSource {
  private generation: McpCatalogGeneration | undefined

  constructor(
    readonly toolLoading: 'eager' | 'on-demand' | 'search',
    readonly searchOptions: McpToolSearchOptions,
  ) {}

  /**
   * Publish the definitions that the normal loader or registry just accepted.
   * @param tools - Current definitions keyed by raw MCP name.
   * @param signal - Connection generation lifetime.
   * @param discovery - Deferred server's exact discovery definition; omitted for eager loading.
   */
  publish(tools: ReadonlyMap<string, ToolDefinition>, signal: AbortSignal, discovery?: ToolDefinition): void {
    this.generation = { tools, signal, ...discovery === undefined ? {} : { discovery } }
  }

  /** Withdraw metadata before removing or replacing the corresponding tool registrations. */
  clear(): void { this.generation = undefined }

  /**
   * Read the live generation without reconnecting or loading tools.
   * @returns Current definitions, or undefined after withdrawal or connection cancellation.
   */
  current(): McpCatalogGeneration | undefined {
    const generation = this.generation
    return generation?.signal.aborted === false ? generation : undefined
  }
}
