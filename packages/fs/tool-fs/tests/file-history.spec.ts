/** Tool ownership, registration, policy forwarding, and stable recovery results. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsCheckpointId, FsCheckpointRollbackReport, FsCheckpointSummary } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as ToolFs from '../src/index.ts'

/** Real file I/O with a controllable checkpoint capability at the consumer boundary. */
class HistoryFs extends LocalFileSystem {
  available = true
  confined = false
  captureOwners: object[] = []
  historyRecords = new Map<object, FsCheckpointSummary[]>()
  rollbackCalls: { owner: object; id: FsCheckpointId; signal: AbortSignal | undefined; policy: SandboxExecutionPolicy | undefined }[] = []
  rollbackResult: FsCheckpointRollbackReport = { status: 'completed', restoredPaths: ['/workspace/report.txt'] }
  rollbackFailure?: FsError

  override get supportsCheckpoints(): boolean { return this.available }
  override get sandboxMode(): SandboxMode | undefined { return this.confined ? 'workspace-write' : undefined }
  override async captureChanges<T>(owner: object, action: () => Promise<T>): Promise<{ value: T }> {
    this.captureOwners.push(owner)
    return { value: await action() }
  }
  override async listCheckpoints(owner: object): Promise<FsCheckpointSummary[]> {
    return this.historyRecords.get(owner) ?? []
  }
  override async rollbackCheckpoint(
    owner: object, id: FsCheckpointId, signal?: AbortSignal, policy?: SandboxExecutionPolicy,
  ): Promise<FsCheckpointRollbackReport> {
    this.rollbackCalls.push({ owner, id, signal, policy })
    if (this.rollbackFailure !== undefined) throw this.rollbackFailure
    return this.rollbackResult
  }
}

async function setup(options: { config?: ToolFs.Config; available?: boolean; confined?: boolean; mount?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-file-history-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })
  provideWorkingDirectoryFixture(ctx, root)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  if (options.confined) await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: root })
  await ctx.plugin(HistoryFs, { cwd: root })
  const fs = ctx.fs as HistoryFs
  fs.available = options.available ?? true
  fs.confined = options.confined ?? false
  const fiber = options.mount === false ? undefined : await ctx.plugin(ToolFs, options.config ?? { checkpoints: true })
  const agent = { session: { header: { cwd: root } } }
  const signal = new AbortController().signal
  let calls = 0
  const call = (name: string, args: object, owner: object | undefined = agent) => executeToolFixture(ctx, {
    signal, callId: brandString<ToolCallId>(`file-history-${++calls}`), name, arguments: args,
    ...owner === undefined ? {} : { agent: owner as never },
  })
  return { ctx, fs, fiber, agent, signal, call, root }
}

it('keeps recovery tools and guidance absent by default', async () => {
  const t = await setup({ config: {} })
  expect(t.ctx.tools.get('file_history')).toBeUndefined()
  expect((await t.ctx.systemPrompt.assemble()).sections.some(s => s.name === 'tool:file_history')).toBe(false)
})

it('refuses explicit history registration without a supporting provider', async () => {
  const t = await setup({ available: false, mount: false })
  await expect(t.ctx.plugin(ToolFs, { checkpoints: true })).rejects.toThrow('checkpoints requires an enabled filesystem checkpoint provider')
})

it('registers history without write/edit and removes both tool and guidance on disposal', async () => {
  const t = await setup({ config: { checkpoints: true, read: false, readImage: false, write: false, edit: false } })
  expect(t.ctx.tools.getAll().map(tool => tool.name)).toEqual(['file_history'])
  const section = () => t.ctx.systemPrompt.assemble().then(prompt => prompt.sections.find(s => s.name === 'tool:file_history'))
  expect((await section())?.text).toContain('Shell commands and external applications are not captured.')
  await t.fiber?.dispose()
  expect(t.ctx.tools.get('file_history')).toBeUndefined()
  expect(await section()).toBeUndefined()
})

it('uses the exact Agent object for listing and does not accept model-supplied owners', async () => {
  const t = await setup()
  const summary: FsCheckpointSummary = {
    id: brandString<FsCheckpointId>('checkpoint-a'), createdAt: 123, paths: ['/workspace/report.txt'], bytes: 42, state: 'ready',
  }
  t.fs.historyRecords.set(t.agent, [summary])
  const result = await t.call('file_history', { action: 'list' })
  expect(result).toMatchObject({ isError: false, value: { status: 'listed', checkpoints: [
    { checkpoint_id: 'checkpoint-a', created_at: 123, paths: summary.paths, bytes: 42, state: 'ready' },
  ], restored_paths: [] }, content: [{ type: 'text', text: 'checkpoint-a: ready, 1 paths, 42 bytes\n- /workspace/report.txt' }] })
  const other = await t.call('file_history', { action: 'list' }, { ...t.agent })
  expect(other).toMatchObject({ isError: false, value: { checkpoints: [] }, content: [{ type: 'text', text: 'No retained file checkpoints for this agent.' }] })
  expect(await t.call('file_history', { action: 'list', owner: 'checkpoint-a' }, { ...t.agent }))
    .toMatchObject({ isError: false, value: { checkpoints: [] } })
})

it.each([{ action: 'list', checkpoint_id: 'id' }, { action: 'restore' }, { action: 'restore', checkpoint_id: '  ' }])(
  'rejects invalid history argument combinations: %j', async (args) => {
    const t = await setup()
    expect(await t.call('file_history', args)).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
    expect(t.fs.rollbackCalls).toEqual([])
  },
)

it.each([{ sandbox_permissions: 'workspace-write' }, { justification: 'unused' }])(
  'rejects escalation fields on listing: %j', async (fields) => {
    const t = await setup({ confined: true })
    expect(await t.call('file_history', { action: 'list', ...fields })).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
  },
)

it('rejects missing Agent context and a provider that no longer supports history', async () => {
  const t = await setup()
  const unowned = await executeToolFixture(t.ctx, {
    signal: t.signal, callId: brandString<ToolCallId>('unowned-history'), name: 'file_history', arguments: { action: 'list' },
  })
  expect(unowned).toMatchObject({ isError: true, error: { info: { code: 'TOOL_CONTEXT_UNAVAILABLE' } } })
  t.fs.available = false
  expect(await t.call('file_history', { action: 'list' })).toMatchObject({ isError: true, error: { info: { code: 'TOOL_CONTEXT_UNAVAILABLE' } } })
})

it('restores an exact opaque ID and reports completed paths without exposing backup data', async () => {
  const t = await setup()
  const result = await t.call('file_history', { action: 'restore', checkpoint_id: ' exact-id ' })
  expect(t.fs.rollbackCalls).toEqual([{ owner: t.agent, id: ' exact-id ', signal: t.signal, policy: undefined }])
  expect(result).toMatchObject({ isError: false, value: { status: 'completed', checkpoint_id: ' exact-id ', checkpoints: [], restored_paths: ['/workspace/report.txt'] },
    content: [{ type: 'text', text: 'Restored 1 paths from checkpoint  exact-id .\n- /workspace/report.txt\nRe-read affected files before further edits. A multi-file rollback is not atomic.' }] })
})

it('retains partial restoration as a value with its first failure', async () => {
  const t = await setup()
  const failure = { path: '/workspace/second.txt', code: 'FS_IO_ERROR' as const, message: 'disk unavailable' }
  t.fs.rollbackResult = { status: 'partial', restoredPaths: ['/workspace/first.txt'], failure }
  const result = await t.call('file_history', { action: 'restore', checkpoint_id: 'partial' })
  expect(result).toMatchObject({ isError: false, value: { status: 'partial', failure, restored_paths: ['/workspace/first.txt'] } })
  expect(result.content).toEqual([{ type: 'text', text: 'Rollback stopped after restoring 1 paths from checkpoint partial.\n- /workspace/first.txt\nFailed: /workspace/second.txt [FS_IO_ERROR] disk unavailable\nRe-read affected files before further edits. A multi-file rollback is not atomic.' }])
})

it('resolves current policy for every restore and preserves denial codes', async () => {
  const t = await setup({ confined: true })
  const policy = vi.spyOn(t.ctx.sandboxPolicy, 'resolve')
    .mockReturnValueOnce({ mode: 'workspace-write', workspaceRoot: t.root })
    .mockReturnValueOnce({ mode: 'read-only', workspaceRoot: t.root })
  await t.call('file_history', { action: 'restore', checkpoint_id: 'first' })
  t.fs.rollbackFailure = new FsError('current permissions deny the target', 'FS_SANDBOX_DENIED')
  const denied = await t.call('file_history', { action: 'restore', checkpoint_id: 'second' })
  expect(policy).toHaveBeenCalledTimes(2)
  expect(t.fs.rollbackCalls.map(c => c.policy?.mode)).toEqual(['workspace-write', 'read-only'])
  expect(denied).toMatchObject({ isError: true, error: { info: { code: 'FS_SANDBOX_DENIED' } } })
  expect(denied.content).toEqual([{ type: 'text', text: expect.stringContaining('[sandbox: file access denied under read-only mode]') as string }])
})

it('preserves provider conflict failures', async () => {
  const t = await setup()
  t.fs.rollbackFailure = new FsError('file changed after the operation', 'FS_CHECKPOINT_CONFLICT')
  expect(await t.call('file_history', { action: 'restore', checkpoint_id: 'stale' })).toMatchObject({
    isError: true, error: { info: { code: 'FS_CHECKPOINT_CONFLICT' } },
  })
})

it('wraps write, edit, and one whole patch using the executing Agent', async () => {
  const t = await setup()
  expect((await t.call('write', { file_path: 'one.txt', content: 'before\n' })).isError).toBe(false)
  expect((await t.call('edit', { file_path: 'one.txt', old_string: 'before', new_string: 'after' })).isError).toBe(false)
  expect((await t.call('apply_patch', { input: '*** Begin Patch\n*** Add File: two.txt\n+two\n*** Add File: three.txt\n+three\n*** End Patch' })).isError).toBe(false)
  expect(t.fs.captureOwners).toEqual([t.agent, t.agent, t.agent])
  expect(await readFile(join(t.root, 'one.txt'), 'utf8')).toBe('after\n')
  expect(await readFile(join(t.root, 'three.txt'), 'utf8')).toBe('three\n')
})

it('passes through ordinary providers and unowned calls without inventing an owner', async () => {
  const t = await setup({ config: {} })
  t.fs.available = false
  expect((await t.call('write', { file_path: 'ordinary.txt', content: 'ordinary' })).isError).toBe(false)
  t.fs.available = true
  const result = await executeToolFixture(t.ctx, {
    signal: t.signal, callId: brandString<ToolCallId>('unowned-write'), name: 'write', arguments: { file_path: 'unowned.txt', content: 'unowned' },
  })
  expect(result.isError).toBe(false)
  expect(t.fs.captureOwners).toEqual([])
})
