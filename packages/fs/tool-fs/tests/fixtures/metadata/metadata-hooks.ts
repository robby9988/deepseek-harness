import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { FsCompanionMetadata } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'

export const name = 'metadata-fixture-hooks'
export const inject = ['fs', 'tools', 'systemPrompt']

/** Substitute NTFS persistence only; real sandbox policy, version guards, tools and history remain mounted. */
export async function apply(ctx: Context): Promise<void> {
  if (!(ctx.fs instanceof LocalFileSystem)) throw new Error('Metadata fixture requires the real local provider')
  const records = new Map<string, { hash: string; metadata: FsCompanionMetadata }>()
  const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex')
  ctx.fs.metadataInternals = { platform: 'win32', backend: {
    async read(path) {
      const record = records.get(path)
      if (record === undefined) return { state: 'absent' }
      return record.hash === await hash(path) ? { state: 'present', metadata: record.metadata } : { state: 'stale' }
    },
    async write(path, _version, metadata) {
      if (metadata === null) records.delete(path)
      else records.set(path, { hash: await hash(path), metadata })
    },
  } }
  await ctx.plugin(ToolFs, { metadata: true, readImage: false })
}
