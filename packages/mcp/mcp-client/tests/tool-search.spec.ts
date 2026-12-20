/** Search and continuation contracts without connecting to an external MCP server. */

import { describe, expect, it, vi } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  McpToolSearch, McpToolSearchError, toolSummary,
  type McpToolSearchCursor, type McpToolSearchOptions, type McpToolSearchPage,
} from '../src/tool-search.ts'

const DEFAULTS: McpToolSearchOptions = { descriptionMaxLength: 160, pageSize: 2, maxBytes: 4096 }

function definition(description: string): ToolDefinition {
  return defineTool({
    name: 'mcp__server__public_name',
    description,
    parameters: { internalParameter: { type: 'string', description: 'Schema details stay out of search pages.' } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: async () => 'This tool must not execute during discovery.',
  })
}

function catalog(rows: ReadonlyArray<readonly [string, string]>): Map<string, ToolDefinition> {
  return new Map(rows.map(([name, description]) => [name, definition(description)]))
}

function searcher(rows: ReadonlyArray<readonly [string, string]>, options: Partial<McpToolSearchOptions> = {}): McpToolSearch {
  const search = new McpToolSearch({ ...DEFAULTS, ...options })
  search.publish(catalog(rows))
  return search
}

function next(page: McpToolSearchPage): McpToolSearchCursor {
  if (page.nextCursor === undefined) throw new Error('Expected this page to have a continuation')
  return page.nextCursor
}

function failure(run: () => unknown): McpToolSearchError {
  try {
    run()
  } catch (error) {
    if (error instanceof McpToolSearchError) return error
    throw error
  }
  throw new Error('Expected a typed search failure')
}

function bytes(page: McpToolSearchPage): number {
  return Buffer.byteLength(JSON.stringify(page), 'utf8')
}

describe('tool summary', () => {
  it.each([
    ['', 4, ''],
    [' \t\n  \t ', 4, ''],
    ['  Search   the\tworkspace.\nLonger details stay out of the summary. ', 160, 'Search the workspace.'],
    ['Heading   \nBody', 7, 'Heading'],
    ['Heading\r\nBody', 7, 'Heading'],
    ['1234', 4, '1234'],
    ['12345', 4, '1...'],
    ['😀abc', 4, '...'],
    ['ab😀cde', 6, 'ab...'],
  ])('summarizes %j within %i UTF-16 code units', (description, limit, expected) => {
    expect(toolSummary(description, limit)).toBe(expected)
    expect(toolSummary(description, limit).length).toBeLessThanOrEqual(limit)
  })
})

describe('MCP tool search', () => {
  it('lists raw names in stable ordinal order and returns only metadata without executing tools', () => {
    const source = catalog([
      ['中', 'Chinese'], ['a-b', 'Hyphen'], ['Z', 'Uppercase'], ['é', 'Accent'],
      ['a', 'Lowercase'], ['_', 'Underscore'], ['A', 'First'],
    ])
    const executions = [...source.values()].map(tool => vi.spyOn(tool, 'execute'))
    const search = new McpToolSearch({ ...DEFAULTS, pageSize: 100 })
    search.publish(source)
    const page = search.search()
    expect(page).toEqual({
      tools: [
        { name: 'A', description: 'First' }, { name: 'Z', description: 'Uppercase' },
        { name: '_', description: 'Underscore' }, { name: 'a', description: 'Lowercase' },
        { name: 'a-b', description: 'Hyphen' }, { name: 'é', description: 'Accent' },
        { name: '中', description: 'Chinese' },
      ],
      total: 7,
    })
    for (const execute of executions) expect(execute).not.toHaveBeenCalled()
  })

  it('matches one case-insensitive literal query in raw names or the full description', () => {
    const search = searcher([
      ['LOOKUP', 'First-line summary.\nA hidden line contains Alpha Beta, CAFÉ, and 中文😀.'],
      ['second', 'Alpha   Beta uses a different literal spacing.'],
      ['third', 'Beta Alpha reverses the words.'],
      ['pattern', 'The literal a.*b is documented here.'],
    ])
    for (const query of ['lookup', 'ALPHA BETA', 'café', '中文😀']) {
      expect(search.search(query)).toEqual({ tools: [{ name: 'LOOKUP', description: 'First-line summary.' }], total: 1 })
    }
    expect(search.search('a.*b')).toEqual({ tools: [{ name: 'pattern', description: 'The literal a.*b is documented here.' }], total: 1 })
    expect(search.search(' Alpha Beta ')).toEqual({ tools: [], total: 0 })
    expect(search.search('missing')).toEqual({ tools: [], total: 0 })
  })

  it('returns a complete empty page before publication and after an empty generation', () => {
    const search = new McpToolSearch(DEFAULTS)
    expect(search.search()).toEqual({ tools: [], total: 0 })
    search.publish(catalog([['one', 'Available']]))
    search.publish(new Map())
    expect(search.search()).toEqual({ tools: [], total: 0 })
  })

  it('continues without duplicates or omissions and treats omitted and empty queries equivalently', () => {
    const search = searcher([['delta', 'D'], ['bravo', 'B'], ['charlie', 'C'], ['alpha', 'A'], ['echo', 'E']])
    const first = search.search()
    const second = search.search('', next(first))
    const last = search.search(undefined, next(second))
    expect(first.tools.map(tool => tool.name)).toEqual(['alpha', 'bravo'])
    expect(second.tools.map(tool => tool.name)).toEqual(['charlie', 'delta'])
    expect(last).toEqual({ tools: [{ name: 'echo', description: 'E' }], total: 5 })
    expect(first.total).toBe(5)
    expect(second.total).toBe(5)
    expect(search.search('', next(first))).toEqual(second)
  })

  it('accepts a case-equivalent query but rejects the same cursor for another matching query', () => {
    const search = searcher([['a', 'Shared metadata'], ['b', 'Shared metadata'], ['c', 'Shared metadata']])
    const cursor = next(search.search('SHARED'))
    expect(search.search('shared', cursor)).toEqual({ tools: [{ name: 'c', description: 'Shared metadata' }], total: 3 })
    const error = failure(() => search.search('hared', cursor))
    expect(error).toBeInstanceOf(HarnessError)
    expect(error.code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
    expect(error.message).not.toContain(cursor)
    expect(error.message).not.toContain('hared')
  })

  it('invalidates cursors after every publication, including identical or empty generations', () => {
    const source = catalog([['a', 'A'], ['b', 'B'], ['c', 'C']])
    const search = new McpToolSearch(DEFAULTS)
    search.publish(source)
    const old = next(search.search())
    search.publish(source)
    expect(failure(() => search.search('', old)).code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
    const current = next(search.search())
    expect(current).not.toBe(old)
    search.publish(new Map())
    expect(failure(() => search.search('', current)).code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
  })

  it('rejects another search instance’s cursor even when it offers identical tools', () => {
    const rows: Array<[string, string]> = [['a', 'A'], ['b', 'B'], ['c', 'C']]
    const first = searcher(rows)
    const second = searcher(rows)
    expect(failure(() => second.search('', next(first.search()))).code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
  })

  it.each([
    '', 'not-a-cursor', `0.${'a'.repeat(64)}`, `-1.${'a'.repeat(64)}`, `01.${'a'.repeat(64)}`,
    `1e0.${'a'.repeat(64)}`, `1.${'a'.repeat(63)}`, `1.${'A'.repeat(64)}`, `1.${'a'.repeat(65)}`,
    `9007199254740992.${'a'.repeat(64)}`,
  ])('rejects malformed or unsafe continuation %j', (cursor) => {
    const search = searcher([['a', 'A'], ['b', 'B'], ['c', 'C']])
    expect(failure(() => search.search('', cursor)).code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
  })

  it('rejects cursor offsets at or beyond the end, tampering within range, and suffixes', () => {
    const search = searcher([['a', 'A'], ['b', 'B'], ['c', 'C']])
    const cursor = next(search.search())
    const digest = cursor.slice(cursor.indexOf('.') + 1)
    for (const invalid of [`3.${digest}`, `99.${digest}`, `1.${digest}`, `${cursor}\n`, `${cursor}.suffix`]) {
      expect(failure(() => search.search('', invalid)).code).toBe('MCP_TOOL_SEARCH_CURSOR_INVALID')
    }
  })

  it('pins metadata until republished and does not expose mutable internal result objects', () => {
    const source = catalog([['original', 'Original description']])
    const search = new McpToolSearch(DEFAULTS)
    search.publish(source)
    source.clear()
    source.set('replacement', definition('Replacement description'))
    const page = search.search()
    expect(page).toEqual({ tools: [{ name: 'original', description: 'Original description' }], total: 1 })
    const item = page.tools[0]
    if (item === undefined) throw new Error('Missing published tool')
    item.name = 'changed by caller'
    item.description = 'Changed by caller'
    expect(search.search()).toEqual({ tools: [{ name: 'original', description: 'Original description' }], total: 1 })
    search.publish(source)
    expect(search.search()).toEqual({ tools: [{ name: 'replacement', description: 'Replacement description' }], total: 1 })
  })

  it('counts complete JSON UTF-8 bytes exactly, including cursor, metadata, escaping, and Unicode', () => {
    const description = '中文😀"\\\t'.repeat(12)
    const rows: Array<[string, string]> = [['alpha"\\', description], ['bravo', description], ['charlie', description]]
    const reference = searcher(rows, { descriptionMaxLength: 512 }).search()
    const exactBytes = bytes(reference)
    expect(exactBytes).toBeGreaterThan(256)
    expect(exactBytes).toBeGreaterThan(JSON.stringify(reference).length)

    const exact = searcher(rows, { descriptionMaxLength: 512, maxBytes: exactBytes }).search()
    expect(exact.tools).toHaveLength(2)
    expect(bytes(exact)).toBe(exactBytes)

    const smaller = searcher(rows, { descriptionMaxLength: 512, maxBytes: exactBytes - 1 })
    const first = smaller.search()
    expect(first.tools.map(tool => tool.name)).toEqual(['alpha"\\'])
    expect(bytes(first)).toBeLessThanOrEqual(exactBytes - 1)
    const second = smaller.search('', next(first))
    expect(second.tools.map(tool => tool.name)).toEqual(['bravo', 'charlie'])
    expect(second.nextCursor).toBeUndefined()
    expect(bytes(second)).toBeLessThanOrEqual(exactBytes - 1)
  })

  it('keeps every page under the minimum byte limit as totals and cursor offsets grow', () => {
    const rows: Array<[string, string]> = Array.from({ length: 25 }, (_, index) => [String(index).padStart(2, '0'), '中文😀'.repeat(4)])
    const search = searcher(rows, { pageSize: 10, maxBytes: 256 })
    const collected: string[] = []
    let cursor: string | undefined
    do {
      const page = search.search('', cursor)
      expect(bytes(page)).toBeLessThanOrEqual(256)
      expect(page.tools.length).toBeGreaterThan(0)
      expect(page.tools.length).toBeLessThanOrEqual(10)
      expect(page.total).toBe(25)
      collected.push(...page.tools.map(tool => tool.name))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    expect(collected).toEqual(rows.map(([name]) => name))
  })

  it('fails explicitly when the next item cannot fit, without skipping it or repeating a cursor', () => {
    const search = searcher([['a', 'Small'], ['b', '中'.repeat(500)], ['c', 'Small']], {
      descriptionMaxLength: 2000, maxBytes: 256,
    })
    const first = search.search()
    expect(first.tools).toEqual([{ name: 'a', description: 'Small' }])
    const error = failure(() => search.search('', next(first)))
    expect(error).toBeInstanceOf(HarnessError)
    expect(error.code).toBe('MCP_TOOL_SEARCH_PAGE_TOO_LARGE')
    expect(error.message).not.toContain('中')
    expect(search.search('c')).toEqual({ tools: [{ name: 'c', description: 'Small' }], total: 1 })
  })

  it('bounds raw tool names as well as summaries, including a single final item without a cursor', () => {
    const search = searcher([['中'.repeat(100), 'Short']], { maxBytes: 256 })
    expect(failure(() => search.search()).code).toBe('MCP_TOOL_SEARCH_PAGE_TOO_LARGE')
  })
})
