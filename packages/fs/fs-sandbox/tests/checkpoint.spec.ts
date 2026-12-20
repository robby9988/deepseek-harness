import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { expect, it, onTestFinished } from 'vitest'
import { assertWorkspaceOutsideTemp, outsideTempWorkspaceParent } from '../../../../scripts/snapshot-workspace-parent.ts'
import { SandboxedFileSystem } from '../src/index.ts'

async function setup() {
  const root = await realpath(await mkdtemp(join(outsideTempWorkspaceParent(), '.dsh-checkpoint-policy-')))
  const ctx = new Context()
  const dispose: (() => Promise<void>)[] = []
  onTestFinished(async () => {
    try {
      for (const cleanup of dispose.reverse()) await cleanup()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  assertWorkspaceOutsideTemp(root)
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspace)
  await mkdir(outside)
  const projections = await ctx.plugin(SessionProjectionRegistry)
  dispose.push(() => projections.dispose())
  const policies = await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  dispose.push(() => policies.dispose())
  const filesystem = await ctx.plugin(SandboxedFileSystem, { cwd: workspace, checkpoints: { enabled: true } })
  dispose.push(() => filesystem.dispose())
  return { ctx, root, workspace, outside, fs: ctx.fs as SandboxedFileSystem, owner: {} }
}

it('reauthorizes restoration with read-only permissions before touching a captured file', async () => {
  const t = await setup()
  const path = join(t.workspace, 'file.txt')
  await writeFile(path, 'before')
  const target = await t.fs.resolve(path)
  const captured = await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after'))
  if (!captured.checkpoint) throw new Error('Expected a captured write')
  await expect(t.fs.rollbackCheckpoint(t.owner, captured.checkpoint.id, undefined, {
    mode: 'read-only', workspaceRoot: t.workspace,
  })).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  expect(await readFile(path, 'utf8')).toBe('after')
  expect(await t.fs.listCheckpoints(t.owner)).toHaveLength(1)
  expect(await t.fs.rollbackCheckpoint(t.owner, captured.checkpoint.id)).toMatchObject({ status: 'completed' })
  expect(await readFile(path, 'utf8')).toBe('before')
})

it('does not reuse an earlier escalation when restoring a group containing an outside path', async () => {
  const t = await setup()
  const insidePath = join(t.workspace, 'inside.txt')
  const outsidePath = join(t.outside, 'outside.txt')
  await writeFile(insidePath, 'inside-before')
  await writeFile(outsidePath, 'outside-before')
  const inside = await t.fs.resolve(insidePath)
  const outside = await t.fs.resolve(outsidePath)
  const captured = await t.fs.captureChanges(t.owner, async () => {
    await t.fs.writeText(inside, 'inside-after')
    await t.fs.writeText(outside, 'outside-after', undefined, undefined, {
      mode: 'danger-full-access', workspaceRoot: t.workspace,
    })
  })
  if (!captured.checkpoint) throw new Error('Expected a captured group')
  await expect(t.fs.rollbackCheckpoint(t.owner, captured.checkpoint.id)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  expect(await readFile(insidePath, 'utf8')).toBe('inside-after')
  expect(await readFile(outsidePath, 'utf8')).toBe('outside-after')
  expect(await t.fs.listCheckpoints(t.owner)).toHaveLength(1)
})

it('rejects a restored path whose ancestor now resolves to another allowed directory', async () => {
  const t = await setup()
  const original = join(t.workspace, 'original')
  const redirected = join(t.workspace, 'redirected')
  const archived = join(t.workspace, 'archived')
  await mkdir(original)
  await mkdir(redirected)
  const path = join(original, 'file.txt')
  await writeFile(path, 'before')
  await writeFile(join(redirected, 'file.txt'), 'unrelated bytes')
  const target = await t.fs.resolve(path)
  const captured = await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after'))
  if (!captured.checkpoint) throw new Error('Expected a captured write')
  await rename(original, archived)
  await symlink(redirected, original, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(t.fs.rollbackCheckpoint(t.owner, captured.checkpoint.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
  expect(await readFile(join(archived, 'file.txt'), 'utf8')).toBe('after')
  expect(await readFile(join(redirected, 'file.txt'), 'utf8')).toBe('unrelated bytes')
})
