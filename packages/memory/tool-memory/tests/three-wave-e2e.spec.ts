/**
 * Real cross-wave end-to-end integration test exercising Wave 1 (structure-aware
 * output compaction in `dsh-spill-policy`), Wave 2 (KV-cache-safe native
 * persistent memory + Muse entropy ledger + `/memory`), and Wave 3 (prefix-cache
 * recallable compaction + `history_read` / `history_search`) together on one
 * live `AgentLoop` over real Git worktrees and disk stores.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import CommandsService from '@deepseek-ai/dsh-commands'
import * as CommandMemory from '@deepseek-ai/dsh-command-memory'
import { parseCheckpointFooter } from '@deepseek-ai/dsh-compaction'
import RecallableCompactionEngine from '@deepseek-ai/dsh-compact-recallable'
import {
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import LocalMemoryService from '@deepseek-ai/dsh-memory-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import LocalSpillStore from '@deepseek-ai/dsh-spill-local'
import * as SpillPolicy from '@deepseek-ai/dsh-spill-policy'
import { hasSpillNotice } from '@deepseek-ai/dsh-spill-policy/src/notice.ts'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as ToolRecall from '@deepseek-ai/dsh-tool-recall'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolMemory from '../src/index.ts'

async function* textReply(text: string): AsyncGenerator<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 6 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* toolCallReply(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): AsyncGenerator<StreamChunk> {
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]!
    const args = JSON.stringify(call.args)
    yield { type: 'block-start', index: i, blockType: 'tool-call' }
    yield {
      type: 'block-end',
      index: i,
      block: { type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: args },
    }
  }
  yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 12 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

class ThreeWaveAdapter extends LlmAdapter {
  readonly mainRequests: GenerateOptions[] = []
  readonly compactionRequests: GenerateOptions[] = []
  readonly extractionRequests: GenerateOptions[] = []
  private mainStep = 0
  private stubCount = 0
  private stateCount = 0
  private extractedOnce = false

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 4000 },
    })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.system?.includes('extract durable cross-session memories')) {
      this.extractionRequests.push(options)
      if (!this.extractedOnce) {
        this.extractedOnce = true
        return textReply(JSON.stringify([
          {
            scope: 'user',
            kind: 'feedback',
            title: 'Never mock databases in E2E',
            summary: 'Always validate against real storage backends',
            content: 'User corrected: always test persistence against real local backends rather than mocks.',
            confidence: 'high',
          },
          {
            scope: 'project',
            kind: 'project',
            title: 'Tentative port convention',
            summary: 'Dev server might prefer 4080',
            content: 'Tentative observation about local preview port conventions needing human confirmation.',
            confidence: 'low',
          },
        ]))
      }
      return textReply('[]')
    }

    if (options.purpose === 'compaction') {
      this.compactionRequests.push(options)
      const isStub = options.system?.includes('frozen archival index stub')
        || options.messages.some(m => JSON.stringify(m.content).includes('index stub'))
      if (isStub) {
        this.stubCount += 1
        return textReply(`Frozen stub #${String(this.stubCount)} covering archived span.\nKeywords: stub-${String(this.stubCount)}`)
      }
      this.stateCount += 1
      return textReply(`Active working state v${String(this.stateCount)}: preserving ongoing verification tasks.`)
    }

    this.mainRequests.push(options)
    this.mainStep += 1
    if (this.mainStep === 1) {
      return toolCallReply([{ id: 'w1-vitest', name: 'run_vitest', args: {} }])
    }
    if (this.mainStep === 2) {
      return toolCallReply([
        {
          id: 'w2-write',
          name: 'memory_write',
          args: {
            scope: 'project',
            kind: 'project',
            title: 'Serial Windows gates',
            summary: 'Always set DSH_GATE_CONCURRENCY=1 on Windows',
            content: 'Run repository verification gates serially on Windows hosts using DSH_GATE_CONCURRENCY=1.',
          },
        },
        {
          id: 'w2-search',
          name: 'memory_search',
          args: { query: 'tracked config' },
        },
      ])
    }
    if (this.mainStep === 3) {
      return textReply('TURN1_COMPLETE')
    }
    return textReply(`ACK_STEP_${String(this.mainStep)}`)
  }
}

/** Build a noisy ~6 KB Vitest output with ANSI colon SGR, CR spinner, 60 passes, and 1 failure. */
function buildNoisyVitestOutput(): string {
  const lines: string[] = [
    '\x1b[38:2:120:200:255mRunning suite...\x1b[0m',
    'Downloading\rPreparing 25%\rPreparing 75%\rPreparing 100%',
  ]
  for (let i = 1; i <= 60; i += 1) {
    lines.push(` \x1b[32m✓\x1b[0m packages/core/tests/case-${String(i).padStart(2, '0')}.spec.ts (12ms)`)
  }
  lines.push(
    ' \x1b[31m×\x1b[0m packages/core/tests/critical-failure.spec.ts > rejects expired token',
    '   AssertionError: expected 200 to be 401 (TOKEN_FAIL_MARKER_777)',
    ' Test Files  1 failed | 60 passed (61)',
    '      Tests  1 failed | 60 passed (61)',
  )
  return lines.join('\n')
}

function runGit(cwd: string, args: readonly string[]): void {
  execFileSync('git', [...args], { cwd, stdio: 'pipe' })
}

describe('three-wave end-to-end integration (output compaction + native memory + recallable compaction)', () => {
  it('runs all three waves together with KV-cache prefix stability, Muse governance, and two-hop lossless recall', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-three-wave-e2e-'))
    const mainRepo = join(dir, 'repo-main')
    const linkedWorktree = join(dir, 'repo-wt')
    const spillRoot = join(dir, 'spills')
    const ctx = new Context()

    try {
      await mkdir(join(mainRepo, 'src'), { recursive: true })
      const trackedFile = join(mainRepo, 'src', 'config.ts')
      await writeFile(trackedFile, 'export const MODE = "v1"\n', 'utf8')
      runGit(mainRepo, ['init'])
      runGit(mainRepo, ['config', 'core.autocrlf', 'false'])
      runGit(mainRepo, ['config', 'user.email', 'test@example.com'])
      runGit(mainRepo, ['config', 'user.name', 'Test User'])
      runGit(mainRepo, ['add', '.'])
      runGit(mainRepo, ['commit', '-m', 'init'])
      runGit(mainRepo, ['worktree', 'add', '-b', 'wt-branch', linkedWorktree])

      await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(dir, 'storages') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      await ctx.plugin(TokenMeter)
      await ctx.plugin(CommandsService)
      await ctx.plugin(LocalSpillStore, { root: spillRoot })
      await ctx.plugin(SpillPolicy, {
        maxInlineTokens: 12_500,
        compaction: {
          enabled: true,
          stripTerminalControl: true,
          minBytes: 512,
          minSavingsRatio: 0.3,
          strategies: { gitDiff: true, testOutput: true, json: true, duplicateLines: true },
        },
      })
      await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
      await ctx.plugin(LocalMemoryService, { root: join(dir, 'memory'), archiveAfterDays: 30 })
      await ctx.plugin(CommandMemory)
      await ctx.plugin(RecallableCompactionEngine, {
        thresholdRatio: 0.5,
        headroomTokens: 0,
        maxTokens: 256,
        retainTokens: 120,
        chunkTokens: 512,
        stubTokens: 128,
        stateMaxTokens: 256,
        recentStubsContext: 2,
        auto: true,
      })
      await ctx.plugin(ToolRecall, { maxReadChars: 4000, defaultSearchLimit: 10, maxSearchLimit: 20, snippetContextChars: 40 })
      await ctx.plugin(ToolMemory, {
        injectBaseline: true,
        maxSearchResults: 10,
        autoExtract: {
          enabled: true,
          everyTurns: 99,
          minTranscriptChars: 80,
          provider: 'e2e',
          model: 'e2e-model',
          maxTokens: 512,
        },
      })

      const rawVitest = buildNoisyVitestOutput()
      let savedSpillCount = 0
      const origSaveText = ctx.spillStore.saveText.bind(ctx.spillStore)
      let lastSpillLocator = ''
      ctx.spillStore.saveText = async (input) => {
        savedSpillCount += 1
        const ref = await origSaveText(input)
        lastSpillLocator = ref.locator
        return ref
      }

      ctx.tools.register(defineTool({
        name: 'run_vitest',
        description: 'Run test suite returning noisy terminal output.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        execute: () => Promise.resolve(rawVitest),
      }))

      const adapter = new ThreeWaveAdapter()
      ctx.llm.registerAdapter(['e2e'], adapter)
      await mountAgentLoopTestHarness(ctx)

      // 1. Linked Git worktrees resolve the exact same workspaceKey.
      const wsMain = await ctx.memory.resolveWorkspace(mainRepo)
      const wsWorktree = await ctx.memory.resolveWorkspace(linkedWorktree)
      expect(wsMain.workspaceKey).toBe(wsWorktree.workspaceKey)

      // Pre-seed a project memory with verifiedPaths and a pinned user memory.
      const seeded = await ctx.memory.write({
        scope: 'project',
        cwd: mainRepo,
        kind: 'project',
        title: 'Tracked config invariant',
        summary: 'Tracks src/config.ts mode value',
        content: 'The tracked config module src/config.ts controls runtime mode flags across worktrees.',
        verifiedPaths: ['src/config.ts'],
      })
      const pinned = await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Pinned user rule',
        summary: 'Always respond concisely in Simplified Chinese',
        content: 'User prefers concise Simplified Chinese explanations with clickable file paths.',
        pinned: true,
      })

      // Launch agent inside the LINKED worktree to verify shared project memory.
      const handle = await ctx.agents.create({
        sessionId: SessionId('three-wave-session'),
        meta: { cwd: linkedWorktree },
        agentOptions: { provider: 'e2e', model: 'e2e-model' },
      })
      const { agent } = handle

      // 2. Turn 1 (3 steps): Wave 1 compaction + Wave 2 byte-identical prefix stability.
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Run tests and save our Windows gate convention.' }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      expect(adapter.mainRequests.length).toBe(3)
      // Wave 1 assertions: compacted inline, ANSI/CR removed, failure preserved, single spill saved verbatim.
      const vitestResultEvent = agent.session.snapshotEvents().find(
        e => e.type === 'tool/result' && e.data.message.toolCallId === ToolCallId('w1-vitest'),
      )
      expect(vitestResultEvent).toBeDefined()
      const vitestText = vitestResultEvent!.type === 'tool/result'
        ? vitestResultEvent!.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
        : ''
      expect(vitestText).not.toContain('\x1b[')
      expect(vitestText).not.toContain('Preparing 25%')
      expect(vitestText).toContain('TOKEN_FAIL_MARKER_777')
      expect(vitestText).toContain('[Compacted (test-output):')
      expect(hasSpillNotice(vitestText)).toBe(true)
      expect(Buffer.byteLength(vitestText, 'utf8')).toBeLessThan(Buffer.byteLength(rawVitest, 'utf8'))
      expect(savedSpillCount).toBe(1)
      expect(await readFile(lastSpillLocator, 'utf8')).toBe(rawVitest)

      // Wave 2 KV-cache prefix assertions: step 1 baseline injected once; steps 2 & 3 preserve byte-identical prefix.
      const baselinesIn = (req: GenerateOptions) =>
        req.messages.filter(m => m.role === 'user' && m.source?.kind === 'memory-baseline')
      expect(baselinesIn(adapter.mainRequests[0]!)).toHaveLength(1)
      expect(baselinesIn(adapter.mainRequests[1]!)).toHaveLength(1)
      expect(baselinesIn(adapter.mainRequests[2]!)).toHaveLength(1)
      const step0Prefix = JSON.stringify(adapter.mainRequests[0]!.messages)
      expect(JSON.stringify(adapter.mainRequests[1]!.messages.slice(0, adapter.mainRequests[0]!.messages.length)))
        .toBe(step0Prefix)
      expect(JSON.stringify(adapter.mainRequests[2]!.messages.slice(0, adapter.mainRequests[0]!.messages.length)))
        .toBe(step0Prefix)
      // Pre-seeded project memory received a hit from step 2's memory_search.
      const hitAfterSearch = await ctx.memory.get(seeded.id, { recordHit: false })
      expect(hitAfterSearch!.hitCount).toBe(1)

      // 3. Muse mechanical drift + hit-neutral `/memory show` + decay check.
      await writeFile(join(linkedWorktree, 'src', 'config.ts'), 'export const MODE = "v2"\n', 'utf8')
      const maintRes = await ctx.commands.execute(agent, '/memory maintain', [], new AbortController().signal)
      expect(maintRes?.result.kind).toBe('success')
      expect(maintRes?.result.text).toContain(seeded.id)

      const showRes = await ctx.commands.execute(agent, `/memory show ${seeded.id}`, [], new AbortController().signal)
      expect(showRes?.result.kind).toBe('success')
      expect(showRes?.result.text).toContain('State: stale')
      expect(showRes?.result.text).toContain('modified path: src/config.ts')
      // Hit-neutral verification: hitCount stays 1 after `/memory show`.
      expect((await ctx.memory.get(seeded.id, { recordHit: false }))!.hitCount).toBe(1)

      // Verify pinned entry survives decay while an aged zero-hit unpinned entry archives.
      const realNow = Date.now
      vi.spyOn(Date, 'now').mockReturnValue(realNow() - 45 * 86_400_000)
      const aged = await ctx.memory.write({
        scope: 'user',
        kind: 'reference',
        title: 'Old unpinned doc',
        summary: 'Rarely consulted reference',
        content: 'Reference entry written 45 days ago with zero hits to verify Muse decay.',
      })
      vi.restoreAllMocks()
      const decayReport = await ctx.memory.maintain(linkedWorktree)
      expect(decayReport.archivedByDecay).toContain(aged.id)
      expect((await ctx.memory.get(aged.id, { recordHit: false }))!.state).toBe('archived')
      expect((await ctx.memory.get(pinned.id, { recordHit: false }))!.state).toBe('active')

      // 4. Multi-pass Wave 3 Recallable Compaction + Wave 2 post-compaction baseline refresh + dual-track extraction.
      const pad = 'diagnostic-context-segment '.repeat(220)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `Span alpha payload ALPHA_SPAN_TOKEN_101 ${pad}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `Span beta payload BETA_SPAN_TOKEN_202 ${pad}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      const readSurfaceCheckpoints = async () => {
        const snap = await ctx.sessionQuery.readSession(agent.session.id)
        const bySeq = new Map(snap.events.map(ev => [ev.seq, ev]))
        return agent.session.surface.nodes
          .map(seq => bySeq.get(seq))
          .filter((ev): ev is Extract<typeof snap.events[number], { type: 'user/message' }> =>
            ev !== undefined && ev.type === 'user/message' && ev.data.source.kind === 'compact-checkpoint')
          .map((ev) => {
            const text = ev.data.content.filter(b => b.type === 'text').map(b => b.text).join('')
            return { seq: ev.seq, text, footer: parseCheckpointFooter(text) }
          })
      }

      // Snapshot committed frozen stubs after the first compaction pass.
      const stubsAfterPass1 = (await readSurfaceCheckpoints()).filter(item => item.footer?.kind === 'stub')

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `Span gamma payload GAMMA_SPAN_TOKEN_303 ${pad}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `Span delta payload DELTA_SPAN_TOKEN_404 ${pad}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      const summaryEvents = agent.session.snapshotEvents().filter(e => e.type === 'compaction/summary')
      expect(summaryEvents.length).toBeGreaterThanOrEqual(2)

      // Assert surface layout: every stub committed earlier stayed byte-identical (same seq + text),
      // and at most one active state checkpoint exists on the current surface.
      const surfaceCheckpoints = await readSurfaceCheckpoints()
      const surfaceStubs = surfaceCheckpoints.filter(c => c.footer?.kind === 'stub')
      const surfaceStates = surfaceCheckpoints.filter(c => c.footer?.kind === 'state')
      expect(surfaceStubs.length).toBeGreaterThanOrEqual(1)
      expect(surfaceStates.length).toBe(1)
      for (const priorStub of stubsAfterPass1) {
        const retained = surfaceStubs.find(s => s.seq === priorStub.seq)
        expect(retained?.text).toBe(priorStub.text)
      }

      // Assert Wave 2 refreshed baseline was injected AFTER compaction with both the mid-session memory and [stale:].
      const allBaselines = agent.session.snapshotEvents().filter(
        e => e.type === 'user/message' && e.data.source.kind === 'memory-baseline',
      )
      expect(allBaselines.length).toBeGreaterThanOrEqual(2)
      const latestBaseline = allBaselines.at(-1)
      const latestBaselineText = latestBaseline?.type === 'user/message'
        ? latestBaseline.data.content.filter(b => b.type === 'text').map(b => b.text).join('')
        : ''
      expect(latestBaselineText).toContain('Serial Windows gates')
      expect(latestBaselineText).toContain('[stale:')

      // Assert Wave 2 dual-track background extraction ran and classified high vs low confidence.
      await vi.waitFor(() => expect(adapter.extractionRequests.length).toBeGreaterThanOrEqual(1))
      await vi.waitFor(async () => {
        const listed = await ctx.memory.list({ cwd: linkedWorktree, state: 'all' })
        expect(listed.some(e => e.title === 'Never mock databases in E2E')).toBe(true)
      })
      const activeList = await ctx.commands.execute(agent, '/memory list active', [], new AbortController().signal)
      expect(activeList?.result.text).toContain('[auto]')
      expect(activeList?.result.text).toContain('Never mock databases in E2E')

      const candidateEntries = await ctx.memory.list({ cwd: linkedWorktree, state: 'candidate' })
      const lowCandidate = candidateEntries.find(e => e.title === 'Tentative port convention')
      expect(lowCandidate).toBeDefined()
      const promoteRes = await ctx.commands.execute(
        agent,
        `/memory promote ${lowCandidate!.id}`,
        [],
        new AbortController().signal,
      )
      expect(promoteRes?.result.kind).toBe('success')
      expect((await ctx.memory.get(lowCandidate!.id, { recordHit: false }))!.state).toBe('active')

      // 5. Wave 3 lossless recall across BOTH frozen stubs AND superseded state checkpoints (`openAt: 'never'`).
      const searchAlpha = await executeModelToolFixture(ctx, {
        callId: ToolCallId('recall-search-alpha'),
        name: 'history_search',
        arguments: { query: 'alpha_span_token_101' },
        agent,
        signal: new AbortController().signal,
      })
      expect(searchAlpha.isError).toBe(false)
      const alphaParsed = JSON.parse(
        searchAlpha.content.filter(b => b.type === 'text').map(b => b.text).join(''),
      ) as { matched: number; hits: { checkpoint: string; snippet: string }[] }
      expect(alphaParsed.matched).toBeGreaterThanOrEqual(1)
      expect(alphaParsed.hits[0]!.snippet).toContain('ALPHA_SPAN_TOKEN_101')

      const readAlpha = await executeModelToolFixture(ctx, {
        callId: ToolCallId('recall-read-alpha'),
        name: 'history_read',
        arguments: { checkpoint: alphaParsed.hits[0]!.checkpoint, offset: 0, limitChars: 300 },
        agent,
        signal: new AbortController().signal,
      })
      expect(readAlpha.isError).toBe(false)
      const alphaPage1 = JSON.parse(
        readAlpha.content.filter(b => b.type === 'text').map(b => b.text).join(''),
      ) as { transcript: string; nextOffset: number | null; truncated: boolean; totalChars: number }
      let stitched = alphaPage1.transcript
      let nextOffset = alphaPage1.nextOffset
      while (nextOffset !== null) {
        const page = await executeModelToolFixture(ctx, {
          callId: ToolCallId(`recall-read-alpha-${String(nextOffset)}`),
          name: 'history_read',
          arguments: { checkpoint: alphaParsed.hits[0]!.checkpoint, offset: nextOffset, limitChars: 600 },
          agent,
          signal: new AbortController().signal,
        })
        expect(page.isError).toBe(false)
        const parsed = JSON.parse(
          page.content.filter(b => b.type === 'text').map(b => b.text).join(''),
        ) as { transcript: string; nextOffset: number | null }
        stitched += parsed.transcript
        nextOffset = parsed.nextOffset
      }
      expect(stitched.length).toBe(alphaPage1.totalChars)
      expect(stitched).toContain('ALPHA_SPAN_TOKEN_101')

      // Search & read BETA_SPAN_TOKEN_202 as well (proving multi-pass reachability across superseded checkpoints).
      const searchBeta = await executeModelToolFixture(ctx, {
        callId: ToolCallId('recall-search-beta'),
        name: 'history_search',
        arguments: { query: 'BETA_SPAN_TOKEN_202' },
        agent,
        signal: new AbortController().signal,
      })
      expect(searchBeta.isError).toBe(false)
      const betaParsed = JSON.parse(
        searchBeta.content.filter(b => b.type === 'text').map(b => b.text).join(''),
      ) as { matched: number; hits: { checkpoint: string; snippet: string }[] }
      expect(betaParsed.matched).toBeGreaterThanOrEqual(1)
      const readBeta = await executeModelToolFixture(ctx, {
        callId: ToolCallId('recall-read-beta'),
        name: 'history_read',
        arguments: { checkpoint: betaParsed.hits[0]!.checkpoint },
        agent,
        signal: new AbortController().signal,
      })
      expect(readBeta.isError).toBe(false)
      expect(readBeta.content.filter(b => b.type === 'text').map(b => b.text).join(''))
        .toContain('BETA_SPAN_TOKEN_202')

      await handle.dispose()
    } finally {
      vi.restoreAllMocks()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
