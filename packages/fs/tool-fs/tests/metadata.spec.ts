/** Consumer composition against the real local provider, with only NTFS calls replaced. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsError, type FsCompanionMetadata } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as ToolFs from '../src/index.ts'

async function setup(enabled = true, available = true) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-file-metadata-'))
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(cwd, { recursive: true, force: true }) })
  await writeFile(join(cwd, 'report.txt'), 'actual report\n')
  provideWorkingDirectoryFixture(ctx, cwd)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd, metadataEnabled: true })
  const fs = ctx.fs as LocalFileSystem
  let record: { bytes: string; metadata: FsCompanionMetadata } | undefined
  const native = {
    read: vi.fn(async (path: string) => {
      if (record === undefined) return { state: 'absent' as const }
      return await readFile(path, 'utf8') === record.bytes
        ? { state: 'present' as const, metadata: record.metadata } : { state: 'stale' as const }
    }),
    write: vi.fn(async (path: string, _version: unknown, metadata: FsCompanionMetadata | null) => {
      record = metadata === null ? undefined : { bytes: await readFile(path, 'utf8'), metadata }
    }),
  }
  fs.metadataInternals = { platform: available ? 'win32' : 'linux', backend: native }
  const fiber = await ctx.plugin(ToolFs, { metadata: enabled, read: false, readImage: false, write: false, edit: false })
  let ordinal = 0
  const call = (args: object) => executeToolFixture(ctx, {
    name: 'file_metadata', arguments: { file_path: 'report.txt', ...args },
    signal: new AbortController().signal, callId: brandString<ToolCallId>(`metadata-${++ordinal}`),
  })
  return { ctx, fs, native, fiber, cwd, call }
}

it('keeps the optional consumer absent unless both configuration and the provider enable it', async () => {
  expect((await setup(false)).ctx.tools.get('file_metadata')).toBeUndefined()
  expect((await setup(true, false)).ctx.tools.get('file_metadata')).toBeUndefined()
})

it('registers only the requested metadata consumer and unregisters it on disposal', async () => {
  const t = await setup()
  expect(t.ctx.tools.getAll().map(tool => tool.name)).toEqual(['file_metadata'])
  await t.fiber.dispose()
  expect(t.ctx.tools.get('file_metadata')).toBeUndefined()
})

it('reads, replaces, clears and invalidates summaries while preserving primary bytes', async () => {
  const t = await setup()
  const observed = vi.fn()
  t.ctx.on('fs/observed', observed)
  expect(await t.call({ action: 'read' })).toMatchObject({ isError: false, value: { state: 'absent' } })
  expect(await t.call({ action: 'write', summary: '营业数据', index_id: 'report-17' })).toMatchObject({ isError: false, value: { state: 'written' } })
  expect(observed).toHaveBeenCalledTimes(1)
  expect(await t.call({ action: 'read' })).toMatchObject({ isError: false, value: { state: 'present', summary: '营业数据', index_id: 'report-17' } })
  expect(await readFile(join(t.cwd, 'report.txt'), 'utf8')).toBe('actual report\n')
  await writeFile(join(t.cwd, 'report.txt'), 'externally changed\n')
  const stale = await t.call({ action: 'read' })
  expect(stale).toMatchObject({ isError: false, value: { state: 'stale' } })
  expect(JSON.stringify(stale)).not.toContain('营业数据')
  expect(await t.call({ action: 'clear' })).toMatchObject({ isError: false, value: { state: 'cleared' } })
  expect(await t.call({ action: 'read' })).toMatchObject({ isError: false, value: { state: 'absent' } })
})

it.each([
  { action: 'write' }, { action: 'read', summary: 'ignored' }, { action: 'clear', index_id: 'ignored' },
  { action: 'read', sandbox_permissions: 'require_escalated' }, { action: 'read', justification: 'unused' },
  { action: 'read', file_path: ' ' },
])('rejects invalid metadata arguments before opening streams: %j', async (args) => {
  const t = await setup()
  expect(await t.call(args)).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
  expect(t.native.read).not.toHaveBeenCalled()
  expect(t.native.write).not.toHaveBeenCalled()
})

it('does not create missing primary files and preserves typed native failures', async () => {
  const t = await setup()
  expect(await t.call({ file_path: 'missing.txt', action: 'write', summary: 'none' })).toMatchObject({ isError: true, error: { info: { code: 'FS_STALE_VERSION' } } })
  expect(t.native.write).not.toHaveBeenCalled()
  t.native.write.mockRejectedValueOnce(new FsError('bounded record', 'FS_TOO_LARGE'))
  expect(await t.call({ action: 'write', summary: 'large' })).toMatchObject({ isError: true, error: { info: { code: 'FS_TOO_LARGE' } } })
})
