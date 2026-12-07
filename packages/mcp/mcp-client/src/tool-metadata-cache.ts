/** Bounded metadata snapshots owned by one MCP connection supervisor. */

import type { Tool } from '@modelcontextprotocol/client'
import type { McpToolMetadataCache } from './tools.ts'

/** Retains a successfully published list for reconnects until its original expiry or explicit invalidation. */
export class ToolMetadataCache implements McpToolMetadataCache {
  private snapshot: { tools: readonly Tool[]; expiresAt: number } | undefined
  private invalidations = 0

  constructor(private readonly ttlMs: number, private readonly maxBytes: number) {}

  get revision(): number { return this.invalidations }

  get(): readonly Tool[] | undefined {
    if (this.snapshot === undefined || this.snapshot.expiresAt <= Date.now()) {
      this.snapshot = undefined
      return undefined
    }
    return this.snapshot.tools
  }

  set(tools: readonly Tool[], revision: number): void {
    if (revision !== this.invalidations || this.ttlMs === 0) return
    let serialized: string | undefined
    try { serialized = JSON.stringify(tools) }
    catch (_error) {
      // An uncacheable list remains usable by its live generation.
      this.snapshot = undefined
      return
    }
    this.snapshot = serialized === undefined || Buffer.byteLength(serialized, 'utf8') > this.maxBytes
      ? undefined : { tools, expiresAt: Date.now() + this.ttlMs }
  }

  clear(): void {
    this.invalidations++
    this.snapshot = undefined
  }
}
