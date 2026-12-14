import type { Tool } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ToolMetadataCache } from '../src/tool-metadata-cache.ts'

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(1_000) })
afterEach(() => vi.restoreAllMocks())

const tools: Tool[] = [{ name: 'remote', description: '工具', inputSchema: { type: 'object' } }]

it('does not retain metadata when the TTL is zero', () => {
  const cache = new ToolMetadataCache(0, 1_048_576)
  cache.set(tools, cache.revision)
  expect(cache.get()).toBeUndefined()
})

it('expires at the original deadline without extending it on a hit', () => {
  const clock = vi.mocked(Date.now)
  const cache = new ToolMetadataCache(100, 1_048_576)
  expect(cache.get()).toBeUndefined()
  cache.set(tools, cache.revision)
  clock.mockReturnValue(1_099)
  expect(cache.get()).toEqual(tools)
  clock.mockReturnValue(1_100)
  expect(cache.get()).toBeUndefined()
})

it('admits the exact UTF-8 byte limit and drops an oversized replacement', () => {
  const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
  expect(bytes).toBeGreaterThan(JSON.stringify(tools).length)
  const cache = new ToolMetadataCache(100, bytes)
  cache.set(tools, cache.revision)
  expect(cache.get()).toEqual(tools)
  cache.set([{ ...tools[0]!, description: '工具多' }], cache.revision)
  expect(cache.get()).toBeUndefined()

  const smaller = new ToolMetadataCache(100, bytes - 1)
  smaller.set(tools, smaller.revision)
  expect(smaller.get()).toBeUndefined()
})

it('drops an existing snapshot when replacement metadata cannot be serialized', () => {
  const properties: NonNullable<Tool['inputSchema']['properties']> = {}
  properties.self = properties
  const replacement: Tool[] = [{ name: 'unserializable', inputSchema: { type: 'object', properties } }]
  const cache = new ToolMetadataCache(100, 1_048_576)
  cache.set(tools, cache.revision)

  cache.set(replacement, cache.revision)

  expect(cache.get()).toBeUndefined()
})

it('clears the snapshot and rejects results from an invalidated request without replacing a newer snapshot', () => {
  const cache = new ToolMetadataCache(100, 1_048_576)
  const before = cache.revision
  cache.set(tools, before)
  cache.clear()
  expect(cache.revision).toBeGreaterThan(before)
  expect(cache.get()).toBeUndefined()
  cache.set(tools, before)
  expect(cache.get()).toBeUndefined()

  const fresh: Tool[] = [{ name: 'fresh', inputSchema: { type: 'object' } }]
  cache.set(fresh, cache.revision)
  cache.set(tools, before)
  expect(cache.get()).toEqual(fresh)
})

it('retains an empty supported catalog at its exact serialized byte limit', () => {
  const exact = new ToolMetadataCache(100, 2)
  exact.set([], exact.revision)
  expect(exact.get()).toEqual([])
  const smaller = new ToolMetadataCache(100, 1)
  smaller.set([], smaller.revision)
  expect(smaller.get()).toBeUndefined()
})
