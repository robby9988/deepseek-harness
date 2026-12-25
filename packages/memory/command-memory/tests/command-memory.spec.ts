import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import LocalMemoryService from '@deepseek-ai/dsh-memory-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as CommandMemory from '../src/index.ts'

async function mountFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cmd-mem-'))
  const repoDir = join(dir, 'repo')
  await mkdir(join(repoDir, '.git'), { recursive: true })
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Commands)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(dir, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(LocalMemoryService, { root: join(dir, 'memory') })
  await ctx.plugin(CommandMemory)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('sess-cmd'), { provider: 'mock', model: 'mock-1' }, { cwd: repoDir })
  const run = async (line: string) => {
    const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
    if (execution === undefined) throw new Error(`command not found: ${line}`)
    return execution.result
  }
  return { dir, repoDir, ctx, run }
}

describe('/memory slash command', () => {
  it('supports dashboard, list, show (without hit inflation), pin/unpin, promote, archive, delete, maintain, and error paths', async () => {
    const { dir, repoDir, ctx, run } = await mountFixture()
    try {
      const emptyStatus = await run('/memory')
      expect(emptyStatus.kind).toBe('success')
      expect(emptyStatus.text).toContain('active=0')

      const emptyList = await run('/memory list')
      expect(emptyList.kind).toBe('success')
      expect(emptyList.text).toContain('No memories found')

      const activeEntry = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'feedback',
        origin: 'auto-high',
        title: 'Run targeted tests',
        summary: 'Avoid full suite',
        content: 'Run targeted vitest specs before broad repository gates.',
        pinned: true,
        verifiedPaths: ['missing.txt'],
      })
      const candidateEntry = await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        state: 'candidate',
        title: 'Candidate note',
        summary: 'Needs review',
        content: 'Review this candidate preference before promoting it.',
      })
      const trackedFile = join(repoDir, 'tracked-cmd.txt')
      const { writeFile } = await import('node:fs/promises')
      await writeFile(trackedFile, 'v1', 'utf8')
      const staleEntry = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Stale entry',
        summary: 'Needs check',
        content: 'An entry that drifts into stale state for display verification.',
        verifiedPaths: ['tracked-cmd.txt'],
      })
      await rm(trackedFile)
      await ctx.memory.maintain(repoDir)
      await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        state: 'stale',
        title: 'Stale without reason',
        summary: 'Fallback label',
        content: 'Entry in stale state with no staleReason field.',
      })

      const status = await run('/memory status')
      expect(status.kind).toBe('success')
      expect(status.text).toContain('Active / Stale:')
      expect(status.text).toContain('[auto]')
      expect(status.text).toContain('[stale: missing path: tracked-cmd.txt]')
      expect(status.text).toContain('Candidates:')

      const listActive = await run('/memory list active')
      expect(listActive.kind).toBe('success')
      expect(listActive.text).toContain(activeEntry.id)

      const show = await run(`/memory show ${activeEntry.id}`)
      expect(show.kind).toBe('success')
      expect(show.text).toContain('Hits: 0')
      expect(show.text).toContain('Verified paths:')
      const showStale = await run(`/memory show ${staleEntry.id}`)
      expect(showStale.kind).toBe('success')
      expect(showStale.text).toContain('Stale reason:')
      // Verify hitCount was NOT incremented by human inspection
      expect((await ctx.memory.get(activeEntry.id, { recordHit: false }))?.hitCount).toBe(0)

      const showUser = await run(`/memory show ${candidateEntry.id}`)
      expect(showUser.kind).toBe('success')
      expect(showUser.text).toContain('Scope: user')

      const pin = await run(`/memory pin ${activeEntry.id}`)
      expect(pin.kind).toBe('success')
      const unpin = await run(`/memory unpin ${activeEntry.id}`)
      expect(unpin.kind).toBe('success')

      const listPinnedCheck = await run('/memory list')
      expect(listPinnedCheck.kind).toBe('success')
      expect(listPinnedCheck.text).toContain(staleEntry.id)

      const promote = await run(`/memory promote ${candidateEntry.id}`)
      expect(promote.kind).toBe('success')
      expect((await ctx.memory.get(candidateEntry.id, { recordHit: false }))?.state).toBe('active')

      const archive = await run(`/memory archive ${activeEntry.id}`)
      expect(archive.kind).toBe('success')
      expect((await ctx.memory.get(activeEntry.id, { recordHit: false }))?.state).toBe('archived')

      const maintain = await run('/memory maintain')
      expect(maintain.kind).toBe('success')
      expect(maintain.text).toContain('Maintenance complete')

      const del = await run(`/memory delete ${activeEntry.id}`)
      expect(del.kind).toBe('success')
      const delMissing = await run(`/memory delete ${activeEntry.id}`)
      expect(delMissing.kind).toBe('error')

      const errObjSpy = vi.spyOn(ctx.memory, 'maintain').mockResolvedValueOnce({
        workspaceKey: activeEntry.workspaceKey!,
        checkedCount: 3,
        reconciledFromDisk: [activeEntry.id],
        markedStale: [staleEntry.id],
        archivedByDecay: [candidateEntry.id],
      })
      const maintainFull = await run('/memory maintain')
      expect(maintainFull.kind).toBe('success')
      expect(maintainFull.text).toContain(activeEntry.id)
      expect(maintainFull.text).toContain(staleEntry.id)
      expect(maintainFull.text).toContain(candidateEntry.id)
      errObjSpy.mockRestore()

      const throwSpy = vi.spyOn(ctx.memory, 'dashboard').mockRejectedValueOnce('plain-string-error')
      const errRes = await run('/memory status')
      expect(errRes.kind).toBe('error')
      expect(errRes.text).toBe('plain-string-error')
      throwSpy.mockRestore()

      const errInstSpy = vi.spyOn(ctx.memory, 'dashboard').mockRejectedValueOnce(new Error('boom'))
      const errInstRes = await run('/memory status')
      expect(errInstRes.kind).toBe('error')
      expect(errInstRes.text).toBe('boom')
      errInstSpy.mockRestore()

      // Error handling branches
      expect((await run('/memory show does-not-exist')).kind).toBe('error')
      expect((await run('/memory list bogus')).kind).toBe('error')
      expect((await run('/memory show')).kind).toBe('error')
      expect((await run('/memory unknown')).kind).toBe('error')
      expect((await run('/memory pin does-not-exist')).kind).toBe('error')
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
