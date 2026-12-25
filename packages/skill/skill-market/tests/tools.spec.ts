/** The read-only `skill_market` tool over a mounted market service. */

import { Context, Service } from '@deepseek-ai/cordis'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SkillMarketError } from '../src/error.ts'
import * as tool from '../src/tools.ts'
import type { SkillMarketQuery, SkillMarketSearchResult, SkillMarketSourceSummary } from '../src/types.ts'

/** The market reads the tool makes. */
interface FakeMarket {
  readonly listSources: () => SkillMarketSourceSummary[]
  readonly search: (sourceId: string, query: SkillMarketQuery) => Promise<SkillMarketSearchResult>
}

/** One registered tool, narrowed to what these tests call. */
interface RegisteredTool {
  readonly name: string
  readonly execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<unknown>
  readonly output: { readonly render: (args: unknown, value: unknown) => unknown }
  readonly presentCall: (args: unknown) => unknown
}

/** A market whose reads fail, for the calls that must not reach one. */
const UNREAD: FakeMarket = {
  listSources: () => { throw new Error('the test did not stub this read') },
  search: () => Promise.reject(new Error('the test did not stub this read')),
}

async function fixture(market: FakeMarket) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const registered: RegisteredTool[] = []
  class Tools extends Service {
    constructor(inner: Context) { super(inner, 'tools') }
    register(definition: unknown): () => void {
      const body = definition as RegisteredTool
      registered.push(body)
      return () => { registered.splice(registered.indexOf(body), 1) }
    }
  }
  class Market extends Service {
    constructor(inner: Context) { super(inner, 'skillMarket') }
    listSources() { return market.listSources() }
    search(sourceId: string, query: SkillMarketQuery) { return market.search(sourceId, query) }
  }
  await ctx.plugin(Tools)
  await ctx.plugin(Market)
  await ctx.plugin(tool)
  const [body] = registered
  if (body === undefined) throw new Error('the tool did not register')
  const call = async (
    args: Record<string, unknown>, signal: AbortSignal = new AbortController().signal,
  ): Promise<Record<string, unknown>> =>
    JSON.parse(await body.execute(args, { signal }) as string) as Record<string, unknown>
  return { call, body }
}

it('registers one skill_market tool once the market is mounted', async () => {
  const { body } = await fixture(UNREAD)
  expect(body.name).toBe('skill_market')
})

it('presents a call and the text its result renders as', async () => {
  const { body } = await fixture(UNREAD)
  const args = { action: 'search', source: 'src' }
  expect(body.presentCall(args)).toEqual({ card: 'generic', title: 'Browse skill sources', kind: 'read', rawInput: args })
  expect(body.output.render(args, '{"source":"src"}')).toEqual([{ type: 'text', text: '{"source":"src"}' }])
})

it('lists the configured sources and why one is unusable', async () => {
  const { call } = await fixture({
    ...UNREAD,
    listSources: () => [
      { id: 'plain', kind: 'github', url: 'owner/repo' },
      { id: 'pinned', kind: 'well-known', url: 'https://x.example', title: 'Pinned', error: 'x.example is a blocked skill host' },
    ],
  })
  expect(await call({ action: 'list_sources' })).toEqual({
    sources: [
      { id: 'plain', kind: 'github', url: 'owner/repo', title: null },
      { id: 'pinned', kind: 'well-known', url: 'https://x.example', title: 'Pinned', error: 'x.example is a blocked skill host' },
    ],
  })
})

it('searches one source and projects the page it asked for', async () => {
  const search = vi.fn(async (): Promise<SkillMarketSearchResult> => ({
    sourceId: 'src',
    entries: [
      { id: 'alpha', name: 'Alpha', description: 'Does one thing', author: 'Ann', version: '1.0.0', tags: ['pdf'], sourceUrl: 'https://x.example/alpha' },
      { id: 'beta', name: 'Beta', tags: [], sourceUrl: 'https://x.example/beta' },
    ],
    total: 5,
    nextOffset: 2,
    installedScopes: { alpha: ['user', 'workspace'] },
    warnings: ['beta: no tarball URL'],
  }))
  const { call } = await fixture({ ...UNREAD, search })
  expect(await call({ action: 'search', source: 'src', query: 'pdf', offset: 2, limit: 2 })).toEqual({
    source: 'src',
    entries: [
      {
        id: 'alpha', name: 'Alpha', description: 'Does one thing', author: 'Ann', version: '1.0.0', tags: ['pdf'],
        sourceUrl: 'https://x.example/alpha', installedScopes: ['user', 'workspace'],
      },
      {
        id: 'beta', name: 'Beta', description: null, author: null, version: null, tags: [],
        sourceUrl: 'https://x.example/beta', installedScopes: [],
      },
    ],
    total: 5,
    nextOffset: 2,
    warnings: ['beta: no tarball URL'],
  })
  expect(search).toHaveBeenCalledWith('src', { text: 'pdf', offset: 2, limit: 2 })
})

it('searches the first page when the call names no bounds', async () => {
  const search = vi.fn(async (): Promise<SkillMarketSearchResult> => ({
    sourceId: 'other', entries: [], total: 0, nextOffset: null, installedScopes: {}, warnings: [],
  }))
  const { call } = await fixture({ ...UNREAD, search })
  expect(await call({ action: 'search', source: 'other' })).toEqual({ source: 'other', entries: [], total: 0, nextOffset: null })
  expect(search).toHaveBeenCalledWith('other', { text: '', offset: 0, limit: 25 })
})

it('refuses a search that names no source', async () => {
  const { call } = await fixture(UNREAD)
  await expect(call({ action: 'search' })).rejects.toBeInstanceOf(ToolArgsError)
})

it.each([
  ['a negative offset', { offset: -1 }],
  ['a fractional offset', { offset: 1.5 }],
  ['a limit below one', { limit: 0 }],
  ['a limit above the maximum', { limit: 101 }],
])('refuses %s', async (_case, page) => {
  const { call } = await fixture(UNREAD)
  await expect(call({ action: 'search', source: 'src', ...page })).rejects.toBeInstanceOf(ToolArgsError)
})

it('refuses an action the tool does not declare', async () => {
  const { call } = await fixture(UNREAD)
  await expect(call({ action: 'install' })).rejects.toBeInstanceOf(ToolArgsError)
})

it('refuses a call whose signal is already aborted', async () => {
  const { call } = await fixture(UNREAD)
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await expect(call({ action: 'list_sources' }, controller.signal)).rejects.toThrow('cancelled')
})

it('stops waiting for a read once the call is cancelled', async () => {
  const { call } = await fixture({ ...UNREAD, search: () => new Promise(() => {}) })
  const controller = new AbortController()
  const pending = call({ action: 'search', source: 'src' }, controller.signal)
  controller.abort(new Error('cancelled'))
  await expect(pending).rejects.toThrow('cancelled')
})

it('rethrows the bare reason a cancelled call aborted with', async () => {
  const { call } = await fixture({ ...UNREAD, search: () => new Promise(() => {}) })
  const controller = new AbortController()
  const pending = call({ action: 'search', source: 'src' }, controller.signal)
  controller.abort('stop')
  await expect(pending).rejects.toBe('stop')
})

it.each([
  ['skill-market/unknown-source', { sourceId: 'src' }, 'SKILL_MARKET_SOURCE_NOT_FOUND'],
  ['skill-market/invalid-source', { sourceId: 'src', reason: 'unknown source kind' }, 'SKILL_MARKET_INVALID_SOURCE'],
  ['skill-market/fetch-failed', { url: 'https://x.example', reason: 'network' }, 'SKILL_MARKET_FETCH_FAILED'],
  ['skill-market/invalid-index', { url: 'https://x.example', reason: 'unexpected-shape' }, 'SKILL_MARKET_INVALID_INDEX'],
  ['skill-market/unknown-entry', { sourceId: 'src', entryId: 'alpha' }, 'SKILL_MARKET_ENTRY_NOT_FOUND'],
] as const)('reports a %s read failure as a typed tool failure', async (code, details, expected) => {
  const { call } = await fixture({
    ...UNREAD,
    search: () => Promise.reject(new RemoteError(code, 'the source refused the read', details)),
  })
  const error = await call({ action: 'search', source: 'src' }).then(() => {
    throw new Error('expected a failure')
  }, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(SkillMarketError)
  expect(error).toMatchObject({ code: expected, message: 'the source refused the read' })
})

it('reports an unclassified read failure', async () => {
  const { call } = await fixture({ ...UNREAD, search: () => Promise.reject(new Error('offline')) })
  await expect(call({ action: 'search', source: 'src' })).rejects.toMatchObject({ code: 'SKILL_MARKET_FAILED', message: 'offline' })
})
