/** Real YAML composition keeps cached and uncached filesystem outcomes aligned. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TextDecoder } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LocalFileSystem from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function boot(configPath: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  // Source-plane composition supplies the real provider through Loader's builtin resolver.
  ctx.loader.builtins['fs-local'] = LocalFileSystem
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

async function setup(readCache: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fs-cache-loader-'))
  roots.push(root)
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- name: cordis:fs-local',
    '  config:',
    `    cwd: ${JSON.stringify(root)}`,
    `    readCache: ${String(readCache)}`,
    '    readCacheMaxBytes: 4096',
    '    readCacheMaxFileBytes: 1024',
    '    readCacheMaxEntries: 2',
    '',
  ].join('\n'))
  return { root, configPath, ctx: await boot(configPath) }
}

describe('local filesystem through cordis.yml', () => {
  it.each([false, true])('preserves text, mutations, errors and cold reload with readCache=%s', async (readCache) => {
    const { root, ctx, configPath } = await setup(readCache)
    const target = await ctx.fs.resolve('note.txt')
    await ctx.fs.writeText(target, '中文\r\noriginal\n')
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('中文\r\noriginal\n')
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await ctx.fs.readText(target)).toBe('中文\r\noriginal\n')
    expect(await ctx.fs.readText(target)).toBe('中文\r\noriginal\n')
    expect(decoded).toHaveBeenCalledTimes(readCache ? 1 : 2)
    await ctx.fs.writeText(target, 'changed\n')
    expect(await ctx.fs.readText(target)).toBe('changed\n')
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('changed\n')
    await ctx.fiber.dispose()
    expect(ctx.fs).toBeUndefined()

    const reloaded = await boot(configPath)
    decoded.mockClear()
    const current = await reloaded.fs.resolve('note.txt')
    expect(await reloaded.fs.readText(current)).toBe('changed\n')
    expect(decoded).toHaveBeenCalledTimes(1)
    await writeFile(join(root, 'note.txt'), Buffer.from([0xff]))
    await expect(reloaded.fs.readText(current)).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
    expect(await readFile(join(root, 'note.txt'))).toEqual(Buffer.from([0xff]))
    await expect(reloaded.fs.readText(await reloaded.fs.resolve('absent'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([false, true])('respects a revoked read permission with readCache=%s', async (readCache) => {
    const { root, ctx } = await setup(readCache)
    const path = join(root, 'private.txt')
    await writeFile(path, 'private')
    const target = await ctx.fs.resolve(path)
    expect(await ctx.fs.readText(target)).toBe('private')
    await chmod(path, 0o000)
    try {
      await expect(ctx.fs.readText(target)).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    } finally { await chmod(path, 0o600) }
  })
})
