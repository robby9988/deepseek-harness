/** Opt-in capability integration uses real NTFS handles on Windows; non-Windows hosts skip. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { LocalFileSystem } from '../src/index.ts'

it.skipIf(process.platform !== 'win32')('replaces the fixed ADS without changing primary bytes or Zone.Identifier', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-ntfs-metadata-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LocalFileSystem, { cwd, metadataEnabled: true, readCache: true })
    const path = join(cwd, 'report.txt')
    await writeFile(path, 'primary bytes\r\n')
    await writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
    const target = await ctx.fs.resolve(path)
    expect(await ctx.fs.readText(target)).toBe('primary bytes\r\n')
    expect(await ctx.fs.readCompanionMetadata(target)).toEqual({ state: 'absent' })
    await ctx.fs.writeCompanionMetadata(target, { summary: 'A'.repeat(4096), indexId: 'long-record' })
    await ctx.fs.writeCompanionMetadata(target, { summary: '短' })
    expect(await ctx.fs.readCompanionMetadata(target)).toEqual({ state: 'present', metadata: { summary: '短' } })
    expect(await ctx.fs.readText(target)).toBe('primary bytes\r\n')
    expect(await readFile(path, 'utf8')).toBe('primary bytes\r\n')
    expect(await readFile(`${path}:Zone.Identifier`, 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
    // An in-place update leaves the companion stream available for digest checking.
    await writeFile(path, 'changed bytes\r\n', { flag: 'r+' })
    expect(await readFile(`${path}:Zone.Identifier`, 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
    expect(await ctx.fs.readCompanionMetadata(target)).toEqual({ state: 'stale' })
    await ctx.fs.writeCompanionMetadata(target, null)
    expect(await ctx.fs.readCompanionMetadata(target)).toEqual({ state: 'absent' })
  } finally {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
