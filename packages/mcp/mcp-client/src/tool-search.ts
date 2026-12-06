/** Bounded metadata search over one published MCP tool generation. @module */

import { createHash, randomUUID } from 'node:crypto'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { truncateWithoutSplittingSurrogatePair } from '@deepseek-ai/dsh-output-retention'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Resolved search budgets; callers validate these before constructing the helper. */
export interface McpToolSearchOptions {
  /** Maximum summary length in UTF-16 code units, including an ellipsis; at least four. */
  descriptionMaxLength: number
  /** Maximum items in a page; an integer from one through one hundred. */
  pageSize: number
  /** Maximum UTF-8 bytes of the complete JSON page; an integer from 256 through 1 MiB. */
  maxBytes: number
}

/** Opaque continuation for one published generation and case-normalized literal query. */
export type McpToolSearchCursor = Branded<'McpToolSearchCursor'>

/** Tool names usable with load_tools, with no schemas, executable definitions, or configuration. */
export interface McpToolSearchPage {
  /** Stable raw-name order; summaries include only the first nonblank description line. */
  tools: Array<{ name: string; description: string }>
  /** Number of matching tools across all pages. */
  total: number
  /** Pass unchanged with the same query to continue; omitted at the end. */
  nextCursor?: McpToolSearchCursor
}

/** Search failures distinguish an invalid continuation from a page that cannot make progress. */
export type McpToolSearchErrorCode = 'MCP_TOOL_SEARCH_CURSOR_INVALID' | 'MCP_TOOL_SEARCH_PAGE_TOO_LARGE'

/** Local search failure whose diagnostic never reflects the supplied query or tool metadata. */
export class McpToolSearchError extends HarnessError {
  override readonly code: McpToolSearchErrorCode

  constructor(message: string, code: McpToolSearchErrorCode) {
    super(message, code)
    this.code = code
  }
}

/**
 * Collapse the first trimmed description line and truncate without splitting a surrogate pair.
 * @param description - full tool description; subsequent lines stay out of the returned summary.
 * @param maxLength - resolved UTF-16 length budget of at least four, including the ellipsis.
 * @returns the first-line summary, or an empty string for a blank description.
 */
export function toolSummary(description: string, maxLength: number): string {
  const trimmed = description.trim()
  const newline = trimmed.indexOf('\n')
  const line = trimmed.slice(0, newline < 0 ? trimmed.length : newline).replace(/\s+/g, ' ').trim()
  return line.length <= maxLength
    ? line
    : truncateWithoutSplittingSurrogatePair(line, maxLength - 3) + '...'
}

interface SearchEntry {
  item: { name: string; description: string }
  lowerName: string
  lowerDescription: string
  /** Serialized item size, including JSON string escaping. */
  bytes: number
}

/** Read-only, bounded tool discovery; each publication invalidates every earlier cursor. */
export class McpToolSearch {
  private generation = randomUUID()
  private entries: readonly SearchEntry[] = []

  constructor(private readonly options: McpToolSearchOptions) {}

  /**
   * Snapshot one generation's searchable metadata, in ordinal raw-name order.
   * @param tools - raw MCP names mapped to their current definitions; later map changes require republishing.
   */
  publish(tools: ReadonlyMap<string, ToolDefinition>): void {
    this.entries = [...tools].sort(([a], [b]) => a < b ? -1 : 1).map(([name, definition]) => {
      const item = { name, description: toolSummary(definition.description, this.options.descriptionMaxLength) }
      return {
        item,
        lowerName: name.toLowerCase(),
        lowerDescription: definition.description.toLowerCase(),
        bytes: Buffer.byteLength(JSON.stringify(item), 'utf8'),
      }
    })
    this.generation = randomUUID()
  }

  /**
   * Search one literal substring in each raw name or full description, ignoring case only.
   * Spaces and word order are significant; there is no regex, token splitting, or locale folding.
   * @param query - literal substring; omission or an empty string lists all tools.
   * @param cursor - unchanged continuation from this generation and case-normalized query.
   * @returns a complete JSON page whose UTF-8 serialization fits maxBytes.
   * @throws McpToolSearchError when the cursor is invalid or the next item cannot fit.
   */
  search(query = '', cursor?: string): McpToolSearchPage {
    const normalized = query.toLowerCase()
    const matches = this.entries.filter(entry => entry.lowerName.includes(normalized) || entry.lowerDescription.includes(normalized))
    const total = matches.length
    const offset = this.offset(cursor, normalized, total)
    // The resolved minimum budget (256 bytes) always holds this 22-byte empty page.
    if (total === 0) return { tools: [], total: 0 }

    const available = matches.slice(offset, offset + this.options.pageSize)
    for (let count = available.length; count > 0; count--) {
      const end = offset + count
      const page: McpToolSearchPage = {
        tools: [], total,
        ...end < total ? { nextCursor: this.cursor(normalized, end) } : {},
      }
      const selected = available.slice(0, count)
      // Replacing [] adds each serialized item and its separating commas. This
      // counts the complete page, including total, cursor, JSON escaping, and UTF-8.
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8')
        + selected.reduce((sum, entry) => sum + entry.bytes, 0) + count - 1
      if (bytes <= this.options.maxBytes) {
        page.tools = selected.map(entry => ({ ...entry.item }))
        return page
      }
    }
    throw new McpToolSearchError('The next tool search item cannot fit the configured page byte limit. Increase the limit or narrow the query.', 'MCP_TOOL_SEARCH_PAGE_TOO_LARGE')
  }

  private cursor(query: string, offset: number): McpToolSearchCursor {
    const digest = createHash('sha256').update(JSON.stringify([this.generation, query, offset])).digest('hex')
    return brandString<McpToolSearchCursor>(`${offset}.${digest}`)
  }

  private offset(cursor: string | undefined, query: string, total: number): number {
    if (cursor === undefined) return 0
    const offset = Number(cursor.slice(0, cursor.indexOf('.')))
    if (!/^[1-9]\d{0,15}\.[0-9a-f]{64}$/.test(cursor)
      || !Number.isSafeInteger(offset) || offset >= total || cursor !== this.cursor(query, offset)) {
      throw new McpToolSearchError('The tool search cursor is invalid or no longer applies. Start this search again without a cursor.', 'MCP_TOOL_SEARCH_CURSOR_INVALID')
    }
    return offset
  }
}
