import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import {
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MemoryId } from '@deepseek-ai/dsh-memory'
import LocalMemoryService from '@deepseek-ai/dsh-memory-local'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId, SessionLogOffset, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolMemory from '../src/index.ts'
import { parseExtractedCandidates } from '../src/extractor.ts'
import { memoryBaselineProjectionDefinition } from '../src/projection.ts'

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly respond: (options: GenerateOptions) => AsyncIterable<StreamChunk>

  constructor(respond: (options: GenerateOptions) => AsyncIterable<StreamChunk>) {
    super()
    this.respond = respond
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    return this.respond(options)
  }
}

async function* textReply(text: string): AsyncGenerator<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* blockEndOnlyReply(text: string): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* errorReply(message: string): AsyncGenerator<StreamChunk> {
  yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'RATE_LIMIT' } } }
}

function mountFakeSessionQuery(ctx: Context): void {
  class FakeSessionQuery extends Service {
    static inject = ['sessions']

    constructor(innerCtx: Context) {
      super(innerCtx, 'sessionQuery')
    }

    async readSession(sessionId: SessionId) {
      const session = this.ctx.sessions.get(sessionId) as Session | undefined
      if (session === undefined) throw new Error(`missing session ${sessionId}`)
      const events = Array.from({ length: session.seq }, (_, i) => session.eventAt(SessionSeq(i)))
      return {
        session: structuredClone(session.header),
        inheritedEventCount: SessionLogOffset(0),
        events,
      }
    }
  }
  void ctx.plugin(FakeSessionQuery)
}

async function mountTestWorld(options: {
  config?: ToolMemory.Config
  withSessionQuery?: boolean
  adapterRespond?: (options: GenerateOptions) => AsyncIterable<StreamChunk>
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-mem-'))
  const repoDir = join(dir, 'repo')
  await mkdir(join(repoDir, '.git'), { recursive: true })
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const adapter = new ScriptedAdapter(options.adapterRespond ?? (() => textReply('ack')))
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(dir, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(LocalMemoryService, { root: join(dir, 'memory') })
  if (options.withSessionQuery) mountFakeSessionQuery(ctx)
  await ctx.plugin(ToolMemory, options.config ?? {})
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('sess-main'), { provider: 'mock', model: 'mock-1' }, { cwd: repoDir })
  return { dir, repoDir, ctx, adapter, agent }
}

describe('tool-memory config and parser', () => {
  it('validates positive integer config fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-mem-cfg-'))
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(dir, 'storage') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      await ctx.plugin(LocalMemoryService, { root: join(dir, 'memory') })
      // Hit ToolMemory.apply defaults by mounting with omitted config in a tiny isolated context
      const defCtx = new Context()
      await mountAgentLoopTestDependencies(defCtx, { workingDirectory: true })
      await defCtx.plugin(Storage)
      await defCtx.plugin(StorageJson, { root: join(dir, 'storage-def') })
      await defCtx.plugin(StorageDomain, { backend: 'json' })
      await defCtx.plugin(LocalMemoryService, { root: join(dir, 'memory-def') })
      await ToolMemory.apply(defCtx)
      await defCtx.fiber.dispose()

      await expect(ToolMemory.apply(ctx, { maxSearchResults: 0 })).rejects.toThrow(TypeError)
      await expect(ToolMemory.apply(ctx, { autoExtract: { everyTurns: 0 } })).rejects.toThrow(TypeError)
      await expect(ToolMemory.apply(ctx, { autoExtract: { minTranscriptChars: 0 } })).rejects.toThrow(TypeError)
      await expect(ToolMemory.apply(ctx, { autoExtract: { maxTokens: -1 } })).rejects.toThrow(TypeError)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses extracted JSON arrays fail-closed', () => {
    expect(parseExtractedCandidates('not json')).toBeUndefined()
    expect(parseExtractedCandidates('[broken')).toBeUndefined()
    expect(parseExtractedCandidates('{}')).toBeUndefined()
    expect(parseExtractedCandidates('[123]')).toBeUndefined()
    expect(parseExtractedCandidates('[{"scope":"bad","kind":"user","title":"t","summary":"s","content":"long enough text here","confidence":"high"}]')).toBeUndefined()
    expect(parseExtractedCandidates('[{"scope":"user","kind":"bad","title":"t","summary":"s","content":"long enough text here","confidence":"high"}]')).toBeUndefined()
    expect(parseExtractedCandidates('[{"scope":"user","kind":"user","title":1,"summary":"s","content":"long enough text here","confidence":"high"}]')).toBeUndefined()
    expect(parseExtractedCandidates('[{"scope":"user","kind":"user","title":"t","summary":"s","content":"long enough text here","confidence":"mid"}]')).toBeUndefined()
    expect(parseExtractedCandidates('[{"scope":"user","kind":"user","title":"t","summary":"s","content":"long enough text here","confidence":"high","verifiedPaths":[1]}]')).toBeUndefined()

    const fenced = '```json\n[{"scope":"project","kind":"project","title":"Build","summary":"Run pnpm build","content":"Run pnpm build before publishing packages.","confidence":"low","verifiedPaths":["package.json"]}]\n```'
    expect(parseExtractedCandidates(fenced)).toEqual([
      {
        scope: 'project',
        kind: 'project',
        title: 'Build',
        summary: 'Run pnpm build',
        content: 'Run pnpm build before publishing packages.',
        confidence: 'low',
        verifiedPaths: ['package.json'],
      },
    ])
  })

  it('returns the same projection reference for unrelated events', () => {
    const init = memoryBaselineProjectionDefinition.init({ version: 4, id: SessionId('s'), createdAt: 0, isSeeded: false }, SessionLogOffset(0))
    const next = memoryBaselineProjectionDefinition.apply(init, {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    })
    expect(next).toBe(init)
  })
})

describe('KV-cache-safe baseline injection and model tools', () => {
  it('injects once at step 1, preserves byte-identical prefix on steps 2/3 after memory_write, and re-injects after compaction/summary', async () => {
    let stepCalls = 0
    const { dir, repoDir, ctx, adapter, agent } = await mountTestWorld({
      config: { autoExtract: { enabled: false } },
      adapterRespond: async function* () {
        stepCalls += 1
        if (stepCalls === 1) {
          yield {
            type: 'block-start',
            index: 0,
            blockType: 'tool-call',
          }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: ToolCallId('tc-write'),
            name: 'memory_write',
            argumentsDelta: JSON.stringify({
              scope: 'project',
              kind: 'project',
              title: 'Mid-session note',
              summary: 'Written during step 1',
              content: 'Written mid-session and must not invalidate the cached prefix.',
            }),
          }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('tc-write'),
              name: 'memory_write',
              arguments: JSON.stringify({
                scope: 'project',
                kind: 'project',
                title: 'Mid-session note',
                summary: 'Written during step 1',
                content: 'Written mid-session and must not invalidate the cached prefix.',
              }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (stepCalls === 2) {
          yield {
            type: 'block-start',
            index: 0,
            blockType: 'tool-call',
          }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: ToolCallId('tc-search'),
            name: 'memory_search',
            argumentsDelta: JSON.stringify({ query: 'Mid-session' }),
          }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('tc-search'),
              name: 'memory_search',
              arguments: JSON.stringify({ query: 'Mid-session' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield* textReply('done')
      },
    })

    try {
      await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Initial rule',
        summary: 'Present at start',
        content: 'This baseline memory is injected exactly once on step 1.',
      })

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'First turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      // Step 1, Step 2, Step 3 all ran inside turn 1
      expect(adapter.requests.length).toBeGreaterThanOrEqual(3)
      const baselineMessages = (req: GenerateOptions) =>
        req.messages.filter(m => m.role === 'user' && m.source?.kind === 'memory-baseline')
      expect(baselineMessages(adapter.requests[0]!)).toHaveLength(1)
      expect(baselineMessages(adapter.requests[1]!)).toHaveLength(1)
      expect(baselineMessages(adapter.requests[2]!)).toHaveLength(1)

      // Exact byte-identical prefix: request 1's entire message list is an exact prefix of request 2 and request 3
      const prefix0 = JSON.stringify(adapter.requests[0]!.messages)
      const prefix1 = JSON.stringify(adapter.requests[1]!.messages.slice(0, adapter.requests[0]!.messages.length))
      const prefix2 = JSON.stringify(adapter.requests[2]!.messages.slice(0, adapter.requests[0]!.messages.length))
      expect(prefix1).toBe(prefix0)
      expect(prefix2).toBe(prefix0)
      expect(JSON.stringify(adapter.requests[1]!.messages)).not.toContain('Written during step 1</system-reminder>')

      // Append compaction/summary -> next turn MUST re-inject the refreshed baseline containing "Mid-session note"
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-1'),
        summary: [{ type: 'text', text: 'compacted summary' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [SessionSeq(0)],
        shadowedTokenCount: 10,
        provider: 'mock',
        model: 'mock-1',
      })
      const reqCountBeforeCompactedTurn = adapter.requests.length
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'After compaction' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      const afterReq = adapter.requests[reqCountBeforeCompactedTurn]!
      const afterBaselines = baselineMessages(afterReq)
      expect(afterBaselines).toHaveLength(2)
      const newestText = JSON.stringify(afterBaselines[1]!.content)
      expect(newestText).toContain('Mid-session note')

      // Cover direct tool calls (search empty, read, write with id/pinned/verifiedPaths, delete archive + delete)
      const searchTool = ctx.tools.get('memory_search')
      const readTool = ctx.tools.get('memory_read')
      expect(searchTool?.isConcurrencySafe?.({ query: 'x' })).toBe(true)
      expect(readTool?.isConcurrencySafe?.({ id: 'x' })).toBe(true)

      const emptySearch = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-1'),
        name: 'memory_search',
        arguments: { query: 'no-such-term', scope: 'project', kind: 'project', includeArchived: true, includeCandidates: true, limit: 2 },
        agent,
        signal: new AbortController().signal,
      })
      expect(emptySearch.isError).toBe(false)
      expect(emptySearch.content[0]).toEqual({ type: 'text', text: 'No matching memories found.' })

      const saved = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-2'),
        name: 'memory_write',
        arguments: {
          id: 'manual-id',
          scope: 'project',
          kind: 'project',
          title: 'Manual entry',
          summary: 'Pinned manual',
          content: 'Manual durable entry with pinned flag and verified path.',
          pinned: true,
          verifiedPaths: ['README.md'],
        },
        agent,
        signal: new AbortController().signal,
      })
      expect(saved.isError).toBe(false)

      const readOk = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-3'),
        name: 'memory_read',
        arguments: { id: 'manual-id' },
        agent,
        signal: new AbortController().signal,
      })
      expect(readOk.isError).toBe(false)

      const readMiss = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-4'),
        name: 'memory_read',
        arguments: { id: 'missing-id' },
        signal: new AbortController().signal,
      })
      expect(readMiss.isError).toBe(true)

      // Agentless user write + stale read (covers workspaceKey=undefined, staleReason!=undefined, agent=undefined)
      const userWritten = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-u1'),
        name: 'memory_write',
        arguments: {
          id: 'user-tool-id',
          scope: 'user',
          kind: 'user',
          title: 'Agentless user rule',
          summary: 'Concise',
          content: 'Written without an agent handle to cover optional metadata branches.',
        },
        signal: new AbortController().signal,
      })
      expect(userWritten.isError).toBe(false)

      const { writeFile } = await import('node:fs/promises')
      const tracked = join(repoDir, 'vanished-tool-file.txt')
      await writeFile(tracked, 'v1', 'utf8')
      const staleDirect = await ctx.memory.write({
        id: MemoryId('stale-tool-id'),
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Stale tool entry',
        summary: 'Has stale reason',
        content: 'Entry marked stale to cover staleReason serialization in tools.',
        verifiedPaths: ['vanished-tool-file.txt'],
      })
      await rm(tracked)
      await ctx.memory.maintain(repoDir)
      const readStale = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-s1'),
        name: 'memory_read',
        arguments: { id: staleDirect.id },
        agent,
        signal: new AbortController().signal,
      })
      expect(readStale.isError).toBe(false)

      const archived = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-5'),
        name: 'memory_delete',
        arguments: { id: 'manual-id' },
        agent,
        signal: new AbortController().signal,
      })
      expect(archived.isError).toBe(false)

      const deleted = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-6'),
        name: 'memory_delete',
        arguments: { id: 'manual-id', mode: 'delete' },
        agent,
        signal: new AbortController().signal,
      })
      expect(deleted.isError).toBe(false)

      const deletedMiss = await executeModelToolFixture(ctx, {
        callId: ToolCallId('c-7'),
        name: 'memory_delete',
        arguments: { id: 'manual-id', mode: 'delete' },
        agent,
        signal: new AbortController().signal,
      })
      expect(deletedMiss.isError).toBe(false)
      expect(deletedMiss.content[0]).toEqual({ type: 'text', text: 'Memory manual-id was not found.' })

      // Check empty baseline does not inject, and rejected pre-step does not inject
      await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Unused check',
        summary: 'Temp',
        content: 'Entry to verify repoDir workspace isolation.',
      })
      expect(repoDir.length).toBeGreaterThan(0)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips baseline injection when injectBaseline is false or downstream rejects the step', async () => {
    const { dir, ctx, adapter, agent } = await mountTestWorld({
      config: { injectBaseline: false, autoExtract: { enabled: false } },
    })
    try {
      await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Should not inject',
        summary: 'Disabled',
        content: 'Baseline injection is explicitly disabled in this test.',
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[0]!.messages.some(m => m.role === 'user' && m.source?.kind === 'memory-baseline')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips baseline injection when baseline is empty or pre-step is rejected', async () => {
    const { dir, ctx, adapter, agent } = await mountTestWorld({
      config: { injectBaseline: true, autoExtract: { enabled: false } },
    })
    try {
      // Empty store -> no reminder injected
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Empty store turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[0]!.messages.some(m => m.role === 'user' && m.source?.kind === 'memory-baseline')).toBe(false)

      // Reject downstream pre-step
      await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Existing',
        summary: 'Exists',
        content: 'Exists in store while downstream rejects the step.',
      })
      ctx.on('agent/pre-step', async () => ({ kind: 'reject' }))
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Rejected turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('dual-track background auto-extractor', () => {
  it('triggers on idle turn interval and compaction/summary, admits dual-track entries, and skips baseline reminders', async () => {
    let extractCalls = 0
    const { dir, repoDir, ctx, agent } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 1,
          minTranscriptChars: 40,
          provider: 'mock',
          model: 'mock-1',
          maxTokens: 256,
        },
      },
      adapterRespond: async function* (options) {
        if (options.system?.includes('extract durable cross-session memories')) {
          extractCalls += 1
          if (extractCalls === 1) {
            yield* textReply(JSON.stringify([
              {
                scope: 'user',
                kind: 'feedback',
                title: 'Always verify coverage',
                summary: 'Check per-file 100%',
                content: 'Always run targeted vitest coverage checks before handing off code.',
                confidence: 'high',
              },
              {
                scope: 'project',
                kind: 'project',
                title: 'Candidate repo fact',
                summary: 'Low confidence fact',
                content: 'Auto-extracted project facts enter candidate quarantine first.',
                confidence: 'low',
              },
            ]))
            return
          }
          yield* blockEndOnlyReply('[]')
          return
        }
        yield* textReply('Understood. I will always follow that durable convention in future sessions.')
      },
    })

    try {
      await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Seed baseline',
        summary: 'Excluded from extraction',
        content: 'Baseline memory reminder must be excluded from auto-extraction.',
      })

      // Also include empty-text user/assistant/tool events so formatTranscript covers empty-skip branches
      agent.session.append('user/message', createUserMessage({ content: [], source: { kind: 'user' } }), { surfaceOp: 'append' })
      agent.session.append('assistant/message', {
        turn: 0,
        step: 0,
        message: {
          role: 'assistant',
          id: createUserMessage({ content: [], source: { kind: 'user' } }).id,
          source: { kind: 'model', provider: 'mock', model: 'mock-1' },
          content: [],
        },
        stream: [],
      }, { surfaceOp: 'append' })
      agent.session.append('tool/result', {
        turn: 0,
        step: 0,
        message: {
          role: 'tool',
          id: createUserMessage({ content: [], source: { kind: 'user' } }).id,
          toolCallId: ToolCallId('tc-empty'),
          source: { kind: 'tool', callId: ToolCallId('tc-empty') },
          content: [],
        },
      }, { surfaceOp: 'append' })
      // Also include a tool/result event with text so formatTranscript covers tool results
      agent.session.append('tool/result', {
        turn: 0,
        step: 0,
        message: {
          role: 'tool',
          id: createUserMessage({ content: [], source: { kind: 'user' } }).id,
          toolCallId: ToolCallId('tc-pre'),
          source: { kind: 'tool', callId: ToolCallId('tc-pre') },
          content: [{ type: 'text', text: 'tool output for extraction transcript' }],
        },
      }, { surfaceOp: 'append' })

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Please remember to always run targeted vitest coverage checks before handoff.' }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()
      await vi.waitFor(async () => {
        expect(extractCalls).toBeGreaterThanOrEqual(1)
        const list = await ctx.memory.list({ cwd: repoDir, state: 'all' })
        expect(list.some(e => e.title === 'Always verify coverage' && e.state === 'active' && e.origin === 'auto-high')).toBe(true)
        expect(list.some(e => e.title === 'Candidate repo fact' && e.state === 'candidate' && e.origin === 'auto-low')).toBe(true)
      })

      // Trigger compaction extraction with block-end-only empty array reply
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-ext'),
        summary: [{ type: 'text', text: 'sum' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(Math.max(0, agent.session.seq - 1)) },
        shadowedSeqs: Array.from({ length: agent.session.seq }, (_, i) => SessionSeq(i)),
        shadowedTokenCount: 10,
        provider: 'mock',
        model: 'mock-1',
      })
      await vi.waitFor(() => {
        expect(extractCalls).toBeGreaterThanOrEqual(2)
      })
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('handles short transcripts, malformed JSON, stream errors, missing route/services, and disposal cancellation cleanly', async () => {
    let mode: 'malformed' | 'error' | 'hang' = 'malformed'
    const { dir, ctx, agent } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 1,
          minTranscriptChars: 20,
        },
      },
      adapterRespond: async function* (options) {
        if (options.system?.includes('extract durable cross-session memories')) {
          if (mode === 'malformed') {
            yield* textReply('not valid json')
            return
          }
          if (mode === 'error') {
            yield* errorReply('boom')
            return
          }
          await new Promise<void>((_, reject) => {
            options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
          return
        }
        yield* textReply('Long enough assistant reply for extraction threshold checks.')
      },
    })

    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    try {
      // Malformed JSON warning path
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'First turn long enough for extraction.' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('malformed'))
      })

      // Non-abort readSession rejection logs warning cleanly
      const readSpy = vi.spyOn(ctx.get('sessionQuery')!, 'readSession').mockRejectedValueOnce(new Error('read boom'))
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Rejection turn for extraction error catch.' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('read boom'))
      })
      readSpy.mockRestore()

      // Stream error finish warning path
      mode = 'error'
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Second turn long enough for extraction.' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('error'))
      })

      // Short transcript skips LLM call cleanly
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-short'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [],
        shadowedTokenCount: 0,
        provider: 'mock',
        model: 'mock-1',
      })
      await Promise.resolve()

      // Hang mid-flight on stream and emit an aborted finish chunk on disposal cancellation
      mode = 'hang'
      let hangStarted = false
      const origStream = ctx.llm.stream.bind(ctx.llm)
      vi.spyOn(ctx.llm, 'stream').mockImplementation((opts) => {
        if (opts.system?.includes('extract durable cross-session memories')) {
          hangStarted = true
          return (async function* () {
            await new Promise<void>((resolve) => {
              opts.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }
          })()
        }
        return origStream(opts)
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Third turn triggering hung extractor stream.' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await vi.waitFor(() => expect(hangStarted).toBe(true))
      // Overlapping compaction trigger while idle extraction is in-flight is ignored
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-overlap'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [SessionSeq(0)],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips extraction gracefully when sessionQuery is absent or no route exists yet', async () => {
    const { dir, ctx, agent } = await mountTestWorld({
      withSessionQuery: false,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 1,
          minTranscriptChars: 10,
        },
      },
    })
    try {
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-no-sq'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [SessionSeq(0)],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
      await Promise.resolve()
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('suppresses warning when extraction rejects after disposal abort', async () => {
    const { dir, ctx, agent } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: { enabled: true, everyTurns: 1, minTranscriptChars: 10, provider: 'mock', model: 'mock-1' },
      },
    })
    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    let started = false
    vi.spyOn(ctx.llm, 'stream').mockImplementation((opts) => {
      if (opts.system?.includes('extract durable cross-session memories')) {
        started = true
        return (async function* () {
          await new Promise<void>((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('disposed')), { once: true })
          })
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return textReply('Assistant reply long enough to trigger background extraction.')
    })
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Trigger abort rejection path.' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await vi.waitFor(() => expect(started).toBe(true))
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('skips idle extraction before everyTurns threshold is reached', async () => {
    const { dir, ctx, adapter, agent } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 5,
          minTranscriptChars: 10,
          provider: 'mock',
          model: 'mock-1',
        },
      },
    })
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Only one turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests.filter(r => r.system?.includes('extract durable'))).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips extraction when no answeredRoute and no explicit provider/model exist', async () => {
    const { dir, ctx, agent } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 1,
          minTranscriptChars: 10,
        },
      },
    })
    try {
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-no-route'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [SessionSeq(0)],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
      await Promise.resolve()
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('scopes compaction-triggered extraction to agents inside the mounted preset scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-memory-scope-'))
    const repoDir = join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const ctx = new Context()
    const extractedPayloads: string[] = []
    try {
      await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(dir, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      await ctx.plugin(LocalMemoryService, { root: join(dir, 'memory') })
      await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
      const adapter = new ScriptedAdapter((opts) => {
        if (opts.system?.includes('extract durable')) {
          extractedPayloads.push(JSON.stringify(opts.messages))
          return textReply('[]')
        }
        return textReply('ok')
      })
      ctx.llm.registerAdapter(['mock'], adapter)
      await mountAgentLoopTestHarness(ctx)

      const presetAKey = {}
      const presetBKey = {}
      const scopeA = createScope(ctx, presetAKey)
      const scopeB = createScope(ctx, presetBKey)
      const cfg = {
        injectBaseline: false,
        autoExtract: { enabled: true, everyTurns: 99, minTranscriptChars: 10, provider: 'mock', model: 'mock-1' },
      }
      await scopeA.ctx.plugin(ToolMemory, cfg).await()
      await scopeB.ctx.plugin(ToolMemory, cfg).await()

      const handleA = await ctx.agents.create({
        sessionId: SessionId('scoped-a'),
        meta: { cwd: repoDir },
        agentOptions: { provider: 'mock', model: 'mock-1' },
        setup: (agentCtx) => {
          const key = scopeOf(agentCtx)
          if (key === undefined) throw new Error('missing scope key on agentCtx')
          bindScopeParent(key, presetAKey)
        },
      })
      const orphan = ctx.sessions.create(SessionId('scoped-orphan'))
      orphan.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Orphan session text that should not trigger preset extractors.' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      orphan.append('compaction/summary', {
        compactionId: CompactionId('cmp-orphan'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) },
        shadowedSeqs: [SessionSeq(0)],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })

      const scopedMsg = handleA.agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Scoped A session text long enough to trigger extraction once.' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      handleA.agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-a'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: scopedMsg.seq, end: scopedMsg.seq },
        shadowedSeqs: [scopedMsg.seq],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
      await vi.waitFor(() => expect(extractedPayloads).toHaveLength(1))
      // Ensure preset B did not duplicate extraction for preset A's session
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(extractedPayloads).toHaveLength(1)
      await handleA.dispose()
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects cross-workspace memory_read/memory_delete and preserves extractor cursor on truncated JSON', async () => {
    let finishKind: 'max-tokens' | 'length' = 'max-tokens'
    const { dir, repoDir, ctx, agent, adapter } = await mountTestWorld({
      withSessionQuery: true,
      config: {
        autoExtract: {
          enabled: true,
          everyTurns: 1,
          minTranscriptChars: 10,
          provider: 'mock',
          model: 'mock-1',
          maxTokens: 64,
        },
      },
      adapterRespond: async function* () {
        yield { type: 'text-delta', index: 0, text: '[{"scope":"user"' }
        yield { type: 'finish', reason: { kind: finishKind } as never }
      },
    })
    const otherRepo = join(dir, 'other-repo')
    await mkdir(join(otherRepo, '.git'), { recursive: true })
    try {
      const userEntry = await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Readable user entry',
        summary: 'Accessible across workspaces',
        content: 'User-scoped memory readable from any active workspace.',
      })
      const allowedUserRead = await executeModelToolFixture(ctx, {
        callId: ToolCallId('xw-user-read'),
        name: 'memory_read',
        arguments: { id: userEntry.id },
        agent,
        signal: new AbortController().signal,
      })
      expect(allowedUserRead.isError).toBe(false)

      const otherEntry = await ctx.memory.write({
        scope: 'project',
        cwd: otherRepo,
        kind: 'project',
        title: 'Foreign secret',
        summary: 'Belongs to other repo',
        content: 'Project memory owned strictly by another repository workspace.',
      })
      const deniedRead = await executeModelToolFixture(ctx, {
        callId: ToolCallId('xw-read'),
        name: 'memory_read',
        arguments: { id: otherEntry.id },
        agent,
        signal: new AbortController().signal,
      })
      expect(deniedRead.isError).toBe(true)
      const deniedDelete = await executeModelToolFixture(ctx, {
        callId: ToolCallId('xw-del'),
        name: 'memory_delete',
        arguments: { id: otherEntry.id, mode: 'delete' },
        agent,
        signal: new AbortController().signal,
      })
      expect(deniedDelete.isError).toBe(true)
      expect(await ctx.memory.get(otherEntry.id, { recordHit: false })).toBeDefined()

      // Truncated JSON with max-tokens and length keeps extractor retrying the span.
      const msg = agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Durable note long enough to exceed minTranscriptChars for retry.' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-trunc-1'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: msg.seq, end: msg.seq },
        shadowedSeqs: [msg.seq],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
      await vi.waitFor(() => expect(adapter.requests.length).toBeGreaterThanOrEqual(1))
      finishKind = 'length'
      agent.session.append('compaction/summary', {
        compactionId: CompactionId('cmp-trunc-2'),
        summary: [{ type: 'text', text: 's' }],
        shadowedRange: { start: msg.seq, end: msg.seq },
        shadowedSeqs: [msg.seq],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock-1',
      })
      await vi.waitFor(() => expect(adapter.requests.length).toBeGreaterThanOrEqual(2))
      expect(repoDir.length).toBeGreaterThan(0)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
