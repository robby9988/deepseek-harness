/** Checkpoint recovery verifies real files and preserves each caller's changes. */
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FsError, type FsCheckpointId, type FsCheckpointSummary, type FsTarget } from '@deepseek-ai/dsh-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { describe, expect, it, onTestFinished } from 'vitest'
import { LocalFileSystem, type Config } from '../src/index.ts'
import { resolveCheckpointConfig } from '../src/checkpoints.ts'

async function setup(config: Config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fs-checkpoint-'))
  const ctx = new Context()
  const fiber = await ctx.plugin(LocalFileSystem, { cwd: root, ...config })
  onTestFinished(async () => {
    try {
      await fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const fs = ctx.fs as LocalFileSystem
  const owner = {}
  const file = async (name: string, content?: string | Uint8Array): Promise<FsTarget> => {
    if (content !== undefined) {
      await mkdir(dirname(join(root, name)), { recursive: true })
      await writeFile(join(root, name), content)
    }
    return fs.resolve(name)
  }
  const bytes = (name: string) => readFile(join(root, name))
  const text = (name: string) => readFile(join(root, name), 'utf8')
  return { ctx, fiber, fs, root, owner, file, bytes, text }
}

async function enabled(overrides: NonNullable<Config['checkpoints']> = {}) {
  const t = await setup({ checkpoints: { enabled: true, ...overrides } })
  t.fs.checkpointInternals.clone = async () => 'unsupported'
  return t
}

function checkpoint(result: { checkpoint?: FsCheckpointSummary }): FsCheckpointSummary {
  if (!result.checkpoint) throw new Error('Expected a retained checkpoint')
  return result.checkpoint
}

function replacementHunks() {
  const [operation] = parsePatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch')
  if (operation?.kind !== 'update') throw new Error('Expected an update operation')
  return operation.hunks
}

describe('disabled checkpoints', () => {
  it('rejects restoring when checkpoint protection is disabled', async () => {
    const t = await setup()
    await expect(t.fs.rollbackCheckpoint(t.owner, brandString<FsCheckpointId>('absent')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_UNAVAILABLE' })
  })

  it('keeps ordinary writes and callback results without retaining a checkpoint', async () => {
    const t = await setup()
    const target = await t.file('a.txt', 'before')
    expect(t.fs.supportsCheckpoints).toBe(false)
    const value = { completed: true }
    const captured = await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'after')
      return value
    })
    expect(captured).toEqual({ value })
    expect(captured.value).toBe(value)
    expect(await t.text('a.txt')).toBe('after')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('preserves the action failure and its already completed write', async () => {
    const t = await setup()
    const target = await t.file('a.txt', 'before')
    const failure = new Error('action failed after the write')
    await expect(t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'after')
      throw failure
    })).rejects.toBe(failure)
    expect(await t.text('a.txt')).toBe('after')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })
})

describe('captured file changes', () => {
  it('captures and restores with the actual default platform strategy and no native overrides', async () => {
    const t = await setup({ checkpoints: { enabled: true } })
    const original = Buffer.from([0, 255, 13, 10, 128])
    const target = await t.file('a.bin', original)
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeBytes(target, Uint8Array.from([1, 2]))))
    expect(await t.fs.rollbackCheckpoint(t.owner, saved.id)).toMatchObject({ status: 'completed' })
    expect(await t.bytes('a.bin')).toEqual(original)
  })

  it('does not retain a create followed by deletion within the same capture', async () => {
    const t = await enabled()
    const target = await t.file('temporary.txt')
    const captured = await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'temporary')
      await t.fs.deleteFile(target)
    })
    expect(captured).not.toHaveProperty('checkpoint')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    expect(await readdir(t.root)).toEqual([])
  })

  it.each(['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile'] as const)(
    'restores exact original bytes after %s', async (operation) => {
      const t = await enabled()
      const original = Buffer.from('old\r\ntail\r\n')
      const target = await t.file('a.txt', original)
      const result = await t.fs.captureChanges(t.owner, async () => {
        switch (operation) {
          case 'writeText': return t.fs.writeText(target, 'replacement')
          case 'writeBytes': return t.fs.writeBytes(target, Uint8Array.from([0, 255, 1, 128]))
          case 'editText': return t.fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: false })
          case 'patchText': return t.fs.patchText(target, replacementHunks())
          case 'deleteFile': return t.fs.deleteFile(target)
        }
      })
      const saved = checkpoint(result)
      expect(t.fs.supportsCheckpoints).toBe(true)
      expect(saved).toMatchObject({ paths: [target.displayPath], bytes: original.length, state: 'ready' })
      expect(await t.fs.listCheckpoints(t.owner)).toEqual([saved])
      expect(await t.fs.rollbackCheckpoint(t.owner, saved.id)).toEqual({ status: 'completed', restoredPaths: [target.displayPath] })
      expect(await t.bytes('a.txt')).toEqual(original)
      expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    },
  )

  it('removes a file created by the captured action', async () => {
    const t = await enabled()
    const target = await t.file('created.txt')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'created')))
    expect(saved).toMatchObject({ paths: [target.displayPath], bytes: 0, state: 'ready' })
    expect(await t.text('created.txt')).toBe('created')
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    await expect(t.bytes('created.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, true])('restores both move targets (existing destination: %s)', async (exists) => {
    const t = await enabled()
    const source = await t.file('source.txt', 'old\r\n')
    const destination = await t.file('destination.txt', exists ? 'destination\n' : undefined)
    const captured = await t.fs.captureChanges(t.owner, () => t.fs.moveFile(source, destination, { hunks: replacementHunks() }))
    expect(captured.value.sourceDeleted).toBe(true)
    expect(await t.text('destination.txt')).toBe('new\r\n')
    await expect(t.bytes('source.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    const restored = await t.fs.rollbackCheckpoint(t.owner, checkpoint(captured).id)
    expect(restored.status).toBe('completed')
    expect(new Set(restored.restoredPaths)).toEqual(new Set([source.displayPath, destination.displayPath]))
    expect(await t.text('source.txt')).toBe('old\r\n')
    if (exists) expect(await t.text('destination.txt')).toBe('destination\n')
    else await expect(t.bytes('destination.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps one original copy when the action changes the same target repeatedly', async () => {
    const t = await enabled({ maxFiles: 1, maxTotalBytes: 8 })
    const target = await t.file('a.txt', 'original')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'first')
      await t.fs.deleteFile(target)
      await t.fs.writeBytes(target, Uint8Array.from([0, 255]))
    }))
    expect(saved).toMatchObject({ paths: [target.displayPath], bytes: 8 })
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('original')
  })

  it('retains completed changes when the callback fails and preserves the original error', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const failure = new Error('failed after publishing a file')
    await expect(t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'after')
      throw failure
    })).rejects.toBe(failure)
    expect(await t.text('a.txt')).toBe('after')
    const [saved] = await t.fs.listCheckpoints(t.owner)
    if (!saved) throw new Error('Expected completed changes to remain recoverable')
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('before')
  })

  it('does not retain a checkpoint when no mutation reaches publication', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'different\n')
    expect(await t.fs.captureChanges(t.owner, async () => 'read-only')).toEqual({ value: 'read-only' })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.patchText(target, replacementHunks())))
      .rejects.toMatchObject({ code: 'FS_PATCH_MISMATCH' })
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    expect(await t.text('a.txt')).toBe('different\n')
  })

  it.skipIf(process.platform === 'win32')('restores the original POSIX mode with the original bytes', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    await chmod(join(t.root, 'a.txt'), 0o640)
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.deleteFile(target)))
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('before')
    expect((await stat(join(t.root, 'a.txt'))).mode & 0o777).toBe(0o640)
  })
})

describe('capture authority and conflicts', () => {
  it('rejects a directory target before any checkpoint or mutation', async () => {
    const t = await enabled()
    await mkdir(join(t.root, 'directory'))
    const target = await t.fs.resolve('directory')
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'text')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect((await stat(join(t.root, 'directory'))).isDirectory()).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('rejects a canonical target replaced by a symlink', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    await t.file('other.txt', 'external')
    await rm(join(t.root, 'a.txt'))
    await symlink(join(t.root, 'other.txt'), join(t.root, 'a.txt'))
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'ours')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('other.txt')).toBe('external')
  })

  it.each(['writeText', 'writeBytes', 'moveFile'] as const)('does not overwrite an external creator during %s publication', async (operation) => {
    const t = await enabled()
    const target = await t.file('created.txt')
    const source = await t.file('source.txt', 'source')
    t.fs.internals.inspectTemp = () => writeFile(join(t.root, 'created.txt'), 'external creator')
    await expect(t.fs.captureChanges(t.owner, async () => {
      if (operation === 'writeText') return t.fs.writeText(target, 'ours')
      if (operation === 'writeBytes') return t.fs.writeBytes(target, Uint8Array.from([1]))
      return t.fs.moveFile(source, target, {})
    })).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
    expect(await t.text('created.txt')).toBe('external creator')
    expect(await t.text('source.txt')).toBe('source')
    const [saved] = await t.fs.listCheckpoints(t.owner)
    expect(saved?.state).toBe('unknown')
    if (!saved) throw new Error('Expected unknown outcome to remain visible')
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
  })

  it('refuses a subsequent write after an external edit within the same capture', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    await expect(t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(target, 'first')
      await writeFile(join(t.root, 'a.txt'), 'external')
      await t.fs.writeText(target, 'second')
    })).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('a.txt')).toBe('external')
  })

  it.each(['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile', 'moveFile'] as const)(
    '%s requires an active capture when protection is enabled', async (operation) => {
      const t = await enabled()
      const target = await t.file('a.txt', 'old\n')
      const destination = await t.file('b.txt', 'destination')
      const run = () => {
        switch (operation) {
          case 'writeText': return t.fs.writeText(target, 'replacement')
          case 'writeBytes': return t.fs.writeBytes(target, Uint8Array.from([0]))
          case 'editText': return t.fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: false })
          case 'patchText': return t.fs.patchText(target, replacementHunks())
          case 'deleteFile': return t.fs.deleteFile(target)
          case 'moveFile': return t.fs.moveFile(target, destination, {})
        }
      }
      await expect(run()).rejects.toMatchObject({ code: 'FS_CHECKPOINT_REQUIRED' })
      expect(await t.text('a.txt')).toBe('old\n')
      expect(await t.text('b.txt')).toBe('destination')
    },
  )

  it('isolates listing and rollback by owner object identity', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    const otherOwner = {}
    expect(await t.fs.listCheckpoints(otherOwner)).toEqual([])
    await expect(t.fs.rollbackCheckpoint(otherOwner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_NOT_FOUND' })
    expect(await t.text('a.txt')).toBe('after')
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('before')
  })

  it('refuses the whole rollback before restoring any file when one target changed externally', async () => {
    const t = await enabled()
    const a = await t.file('a.txt', 'before-a')
    const b = await t.file('b.txt', 'before-b')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(a, 'after-a')
      await t.fs.writeText(b, 'after-b')
    }))
    await writeFile(join(t.root, 'b.txt'), 'external edit')
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('a.txt')).toBe('after-a')
    expect(await t.text('b.txt')).toBe('external edit')
    expect((await t.fs.listCheckpoints(t.owner)).map(entry => entry.id)).toEqual([saved.id])
  })

  it('preserves an external recreation of a captured deletion', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.deleteFile(target)))
    await writeFile(join(t.root, 'a.txt'), 'external recreation')
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('a.txt')).toBe('external recreation')
  })
})

describe('checkpoint budgets', () => {
  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid checkpoint limits (%s)', (limit) => {
    expect(() => resolveCheckpointConfig({ maxFiles: limit })).toThrow(expect.objectContaining({ code: 'FS_CHECKPOINT_LIMIT' }))
  })

  it('resolves bounded defaults without an explicit configuration', () => {
    expect(resolveCheckpointConfig()).toMatchObject({ enabled: false, maxFiles: 64, maxCheckpoints: 8 })
  })

  it('rejects an oversized original before modifying it', async () => {
    const t = await enabled({ maxFileBytes: 3 })
    const target = await t.file('a.txt', 'four')
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_LIMIT' })
    expect(await t.text('a.txt')).toBe('four')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('accepts exact file and total byte limits and restores binary bytes', async () => {
    const t = await enabled({ maxFileBytes: 4, maxTotalBytes: 4 })
    const original = Uint8Array.from([0, 255, 128, 10])
    const target = await t.file('a.bin', original)
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeBytes(target, Uint8Array.from([1]))))
    expect(saved.bytes).toBe(4)
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.bytes('a.bin')).toEqual(Buffer.from(original))
  })

  it.each([
    { maxTotalBytes: 5 },
    { maxFiles: 1 },
  ])('keeps earlier changes recoverable when a later capture exceeds %j', async (limit) => {
    const t = await enabled(limit)
    const a = await t.file('a.txt', 'aaa')
    const b = await t.file('b.txt', 'bbb')
    await expect(t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(a, 'after-a')
      await t.fs.writeText(b, 'after-b')
    })).rejects.toMatchObject({ code: 'FS_CHECKPOINT_LIMIT' })
    expect(await t.text('a.txt')).toBe('after-a')
    expect(await t.text('b.txt')).toBe('bbb')
    const [saved] = await t.fs.listCheckpoints(t.owner)
    if (!saved) throw new Error('Expected earlier changes to remain recoverable')
    expect(saved.paths).toEqual([a.displayPath])
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('aaa')
    expect(await t.text('b.txt')).toBe('bbb')
  })

  it.each([{ maxTotalBytes: 5 }, { maxFiles: 1 }])('shares %j across concurrent mutations in one capture', async (limit) => {
    const t = await enabled(limit)
    const targets = [await t.file('a.txt', 'aaa'), await t.file('b.txt', 'bbb')]
    const captured = await t.fs.captureChanges(t.owner, () => Promise.allSettled(
      targets.map((target, index) => t.fs.writeText(target, `changed-${index}`)),
    ))
    expect(captured.value.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(captured.value.filter(result => result.status === 'rejected')).toMatchObject([
      { reason: { code: 'FS_CHECKPOINT_LIMIT' } },
    ])
    const saved = checkpoint(captured)
    expect(saved.paths).toHaveLength(1)
    expect(saved.bytes).toBe(3)
    const contents = await Promise.all([t.text('a.txt'), t.text('b.txt')])
    const changed = captured.value.findIndex(result => result.status === 'fulfilled')
    expect(contents[changed]).toBe(`changed-${changed}`)
    expect(contents[1 - changed]).toBe(changed === 0 ? 'bbb' : 'aaa')
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await Promise.all([t.text('a.txt'), t.text('b.txt')])).toEqual(['aaa', 'bbb'])
  })
})

describe('backup and recovery failures', () => {
  it('rejects a tampered backup before restoring any target', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    const directory = (await readdir(t.root)).find(name => name.startsWith('.dsh-checkpoint-'))
    if (!directory) throw new Error('Expected a retained private backup')
    await writeFile(join(t.root, directory, 'contents'), 'tampered')
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('a.txt')).toBe('after')
  })

  it('refuses later mutations once a failed publication has an unknown outcome', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    const other = await t.file('b.txt', 'before')
    const failure = new Error('unexpected publication defect')
    t.fs.internals.inspectTemp = async () => {
      await writeFile(join(t.root, 'a.txt'), 'external')
      throw failure
    }
    await t.fs.captureChanges(t.owner, async () => {
      await expect(t.fs.writeText(target, 'ours')).rejects.toBe(failure)
      delete t.fs.internals.inspectTemp
      await expect(t.fs.writeText(other, 'second')).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    })
    expect(await t.text('a.txt')).toBe('external')
    expect(await t.text('b.txt')).toBe('before')
    expect((await t.fs.listCheckpoints(t.owner))[0]?.state).toBe('unknown')
  })

  it.each([false, true])('preserves restore error identity and only converts expected I/O failures (errno: %s)', async (errno) => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    const failure = errno ? Object.assign(new Error('access denied'), { code: 'EACCES' }) : new Error('restore defect')
    t.fs.checkpointInternals.inspectRestore = () => { throw failure }
    if (errno) {
      expect(await t.fs.rollbackCheckpoint(t.owner, saved.id)).toMatchObject({
        status: 'partial', restoredPaths: [], failure: { code: 'FS_PERMISSION_DENIED' },
      })
    } else await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toBe(failure)
    expect(await t.text('a.txt')).toBe('after')
  })

  it('cancels an incomplete backup without publishing or retaining it', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    const controller = new AbortController()
    t.fs.checkpointInternals.clone = async () => {
      controller.abort()
      return 'unsupported'
    }
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after', undefined, controller.signal)))
      .rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(await t.text('a.txt')).toBe('original')
    expect(await readdir(t.root)).toEqual(['a.txt'])
  })

  it('stops before mutation when the backup copy fails and removes incomplete backup files', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    t.fs.checkpointInternals.copy = async () => { throw new FsError('backup disk unavailable', 'FS_IO_ERROR') }
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    expect(await t.text('a.txt')).toBe('before')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    expect(await readdir(t.root)).toEqual(['a.txt'])
  })

  it('does not downgrade a clone I/O failure to an ordinary copy', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    t.fs.checkpointInternals.clone = async () => { throw new FsError('clone failed', 'FS_IO_ERROR') }
    t.fs.checkpointInternals.copy = async () => { throw new Error('Unexpected fallback after an I/O failure') }
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    expect(await t.text('a.txt')).toBe('before')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('accepts a mocked successful clone above the ordinary-copy threshold', async () => {
    const t = await enabled({ maxFileBytes: 1, maxTotalBytes: 16 })
    const original = Buffer.from('before')
    const target = await t.file('a.txt', original)
    const sources: string[] = []
    t.fs.checkpointInternals.clone = async (source, destination, expectedBytes) => {
      sources.push(source)
      expect(expectedBytes).toBe(original.length)
      await copyFile(source, destination)
      return 'cloned'
    }
    t.fs.checkpointInternals.copy = async () => { throw new Error('Unexpected copy after a successful clone') }
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    expect(sources).toEqual([target.targetKey])
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(sources).toHaveLength(2)
    expect(await t.bytes('a.txt')).toEqual(original)
  })

  it('rejects a source changed during backup and preserves the external write', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    t.fs.checkpointInternals.inspectCapture = () => writeFile(join(t.root, 'a.txt'), 'external edit')
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'ours')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text('a.txt')).toBe('external edit')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('keeps the actual partial-move result and can recover its published destination', async () => {
    const t = await enabled()
    const source = await t.file('source.txt', 'source')
    const destination = await t.file('destination.txt', 'destination')
    t.fs.internals.removeFile = async () => { throw Object.assign(new Error('source removal denied'), { code: 'EACCES' }) }
    const captured = await t.fs.captureChanges(t.owner, () => t.fs.moveFile(source, destination, {}))
    expect(captured.value).toMatchObject({ sourceDeleted: false, sourceFailure: { code: 'FS_PERMISSION_DENIED' } })
    expect(await t.text('source.txt')).toBe('source')
    expect(await t.text('destination.txt')).toBe('source')
    delete t.fs.internals.removeFile
    expect((await t.fs.rollbackCheckpoint(t.owner, checkpoint(captured).id)).status).toBe('completed')
    expect(await t.text('source.txt')).toBe('source')
    expect(await t.text('destination.txt')).toBe('destination')
  })

  it('reports completed restorations before a later restore fails', async () => {
    const t = await enabled()
    const a = await t.file('a.txt', 'before-a')
    const b = await t.file('b.txt', 'before-b')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(a, 'after-a')
      await t.fs.writeText(b, 'after-b')
    }))
    let restoring = 0
    t.fs.checkpointInternals.inspectRestore = () => {
      if (++restoring === 2) throw new FsError('restore disk unavailable', 'FS_IO_ERROR')
    }
    const report = await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(report).toMatchObject({ status: 'partial', failure: { code: 'FS_IO_ERROR' } })
    expect(report.restoredPaths).toHaveLength(1)
    for (const [name, target] of [['a', a], ['b', b]] as const) {
      expect(await t.text(`${name}.txt`)).toBe(`${report.restoredPaths.includes(target.displayPath) ? 'before' : 'after'}-${name}`)
    }
    expect((await t.fs.listCheckpoints(t.owner)).map(entry => entry.id)).toEqual([saved.id])
  })

  it('rejects pre-cancelled restoration without consuming the checkpoint', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id, AbortSignal.abort())).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(await t.text('a.txt')).toBe('after')
    expect((await t.fs.listCheckpoints(t.owner)).map(entry => entry.id)).toEqual([saved.id])
    await t.fs.rollbackCheckpoint(t.owner, saved.id)
    expect(await t.text('a.txt')).toBe('before')
  })

  it('reports cancellation during restoration without publishing the cancelled file', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    const controller = new AbortController()
    t.fs.checkpointInternals.inspectRestore = () => { controller.abort() }
    const report = await t.fs.rollbackCheckpoint(t.owner, saved.id, controller.signal)
    expect(report).toMatchObject({ status: 'partial', restoredPaths: [], failure: { path: target.displayPath, code: 'FS_ABORTED' } })
    expect(await t.text('a.txt')).toBe('after')
  })
})

describe('capture lifetime and retention', () => {
  it('removes all owners private backups when the providing fiber is disposed', async () => {
    const t = await enabled()
    const a = await t.file('a.txt', 'original-a')
    const b = await t.file('b.txt', 'original-b')
    await t.fs.captureChanges(t.owner, () => t.fs.writeText(a, 'changed-a'))
    await t.fs.captureChanges({}, () => t.fs.writeText(b, 'changed-b'))
    expect((await readdir(t.root)).filter(name => name.startsWith('.dsh-checkpoint-'))).toHaveLength(2)
    await t.fiber.dispose()
    expect((await readdir(t.root)).sort()).toEqual(['a.txt', 'b.txt'])
    await expect(t.fs.captureChanges(t.owner, async () => undefined)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_UNAVAILABLE' })
    expect(await t.text('a.txt')).toBe('changed-a')
  })

  it('lists existing owner history inside a capture and refuses a nested rollback', async () => {
    const t = await enabled({ ttlMs: 10 })
    let now = 1000
    t.fs.checkpointInternals.now = () => now
    const target = await t.file('a.txt', 'original')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    await t.fs.captureChanges(t.owner, async () => {
      expect(await t.fs.listCheckpoints(t.owner)).toEqual([saved])
      await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
      now += 11
      expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    })
  })

  it('keeps a committed mutation successful when backup cleanup fails', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'original')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    t.fs.checkpointInternals.removeBackup = async () => { throw new Error('cleanup unavailable') }
    expect(await t.fs.rollbackCheckpoint(t.owner, saved.id)).toMatchObject({ status: 'completed' })
    expect(await t.text('a.txt')).toBe('original')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('joins nested captures for the same owner and rejects a different nested owner', async () => {
    const t = await enabled()
    const a = await t.file('a.txt', 'before-a')
    const b = await t.file('b.txt', 'before-b')
    const captured = await t.fs.captureChanges(t.owner, async () => {
      await t.fs.writeText(a, 'after-a')
      expect(await t.fs.captureChanges(t.owner, () => t.fs.writeText(b, 'after-b'))).not.toHaveProperty('checkpoint')
      await expect(t.fs.captureChanges({}, async () => 'other')).rejects.toMatchObject({ code: 'FS_CHECKPOINT_REQUIRED' })
    })
    expect(await t.fs.listCheckpoints(t.owner)).toHaveLength(1)
    await t.fs.rollbackCheckpoint(t.owner, checkpoint(captured).id)
    expect(await t.text('a.txt')).toBe('before-a')
    expect(await t.text('b.txt')).toBe('before-b')
  })

  it('serializes whole captures while keeping each owner history separate', async () => {
    const t = await enabled()
    const otherOwner = {}
    const a = await t.file('a.txt', 'before-a')
    const b = await t.file('b.txt', 'before-b')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const order: string[] = []
    const first = t.fs.captureChanges(t.owner, async () => {
      order.push('first-start')
      entered.resolve(undefined)
      await release.promise
      await t.fs.writeText(a, 'after-a')
      order.push('first-end')
    })
    let second: ReturnType<LocalFileSystem['captureChanges']> | undefined
    try {
      await entered.promise
      second = t.fs.captureChanges(otherOwner, async () => {
        order.push('second')
        await t.fs.writeText(b, 'after-b')
      })
    } finally {
      release.resolve(undefined)
      await first
    }
    if (second === undefined) throw new Error('Expected a second capture')
    expect(checkpoint(await second).paths).toEqual([b.displayPath])
    expect(order).toEqual(['first-start', 'first-end', 'second'])
    expect((await t.fs.listCheckpoints(t.owner)).map(entry => entry.paths)).toEqual([[a.displayPath]])
    expect((await t.fs.listCheckpoints(otherOwner)).map(entry => entry.paths)).toEqual([[b.displayPath]])
  })

  it('rejects an asynchronous mutation that outlives its capture callback', async () => {
    const t = await enabled()
    const target = await t.file('a.txt', 'before')
    const release = Promise.withResolvers<undefined>()
    let escaped: Promise<unknown> | undefined
    expect(await t.fs.captureChanges(t.owner, async () => {
      escaped = release.promise.then(() => t.fs.writeText(target, 'late'))
    })).not.toHaveProperty('checkpoint')
    release.resolve(undefined)
    await expect(escaped).rejects.toMatchObject({ code: 'FS_CHECKPOINT_REQUIRED' })
    expect(await t.text('a.txt')).toBe('before')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('evicts the oldest checkpoint before retaining another at capacity', async () => {
    const t = await enabled({ maxCheckpoints: 1 })
    const target = await t.file('a.txt', 'original')
    const first = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'first')))
    const second = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'second')))
    expect((await t.fs.listCheckpoints(t.owner)).map(entry => entry.id)).toEqual([second.id])
    await expect(t.fs.rollbackCheckpoint(t.owner, first.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_NOT_FOUND' })
    await t.fs.rollbackCheckpoint(t.owner, second.id)
    expect(await t.text('a.txt')).toBe('first')
    expect(await readdir(t.root)).toEqual(['a.txt'])
  })

  it('expires checkpoints using the provider clock without changing the live file', async () => {
    const t = await enabled({ ttlMs: 10 })
    let now = 1000
    t.fs.checkpointInternals.now = () => now
    const target = await t.file('a.txt', 'before')
    const saved = checkpoint(await t.fs.captureChanges(t.owner, () => t.fs.writeText(target, 'after')))
    now += 11
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
    await expect(t.fs.rollbackCheckpoint(t.owner, saved.id)).rejects.toMatchObject({ code: 'FS_CHECKPOINT_NOT_FOUND' })
    expect(await t.text('a.txt')).toBe('after')
    expect(await readdir(t.root)).toEqual(['a.txt'])
  })
})
