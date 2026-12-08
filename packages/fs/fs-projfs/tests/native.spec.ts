/** Explicit Windows feature verification; never enables a Windows feature or elevates. */
import { mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mountResources } from '../src/mount.ts'

it.skipIf(process.platform !== 'win32' || process.env.DSH_VERIFY_PROJFS !== '1')('hydrates real projected files and vetoes mutation on an enabled Windows host', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-projfs-native-'))
  const root = join(parent, 'resources')
  const content = '本地投影\n'.repeat(3000)
  let mount: Awaited<ReturnType<typeof mountResources>>
  try {
    mount = await mountResources({ enabled: true, mountRoot: root, resources: [{ path: 'docs/report.txt', content }, { path: 'empty.txt', content: '' }] })
    expect(await readdir(root)).toEqual(expect.arrayContaining(['docs', 'empty.txt']))
    expect(await readFile(join(root, 'docs', 'report.txt'), 'utf8')).toBe(content)
    expect(await readFile(join(root, 'empty.txt'), 'utf8')).toBe('')
    await expect(writeFile(join(root, 'docs', 'report.txt'), 'change')).rejects.toThrow()
    await expect(unlink(join(root, 'docs', 'report.txt'))).rejects.toThrow()
    await expect(rename(join(root, 'docs', 'report.txt'), join(root, 'docs', 'other.txt'))).rejects.toThrow()
    expect(await readFile(join(root, 'docs', 'report.txt'), 'utf8')).toBe(content)
    await mount?.dispose()
    mount = undefined
  } finally {
    await mount?.dispose()
    await rm(parent, { recursive: true, force: true })
  }
}, 30000)
