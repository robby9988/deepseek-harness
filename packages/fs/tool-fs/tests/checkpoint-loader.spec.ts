import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { describe, expect, it } from 'vitest'

const binScript = fileURLToPath(new URL('../../../../apps/cli/src/bin.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/checkpoints/cordis.patch.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const task = 'Apply the three-file patch, list its checkpoint, restore it, and read the restored file.'

describe('file checkpoints through the shipped headless profile', () => {
  it('loads opt-in bounds, groups a real patch, and restores independently observed disk bytes', async () => {
    let session = ''
    const result = await runLoaderSmoke({
      label: 'file checkpoint rollback',
      tempDirPrefix: 'dsh-checkpoint-loader-',
      binScript,
      configPath,
      sourceImport: 'tsx/esm',
      binArgs: ['--profile', 'headless', '--patch', configPath, '--permission-mode', 'workspace-write', task],
      tsconfigPath,
      processTimeoutMs: 60_000,
      env: { DSH_TELEMETRY_DISABLED: '1' },
      prepare: async (cwd) => {
        await writeFile(join(cwd, 'tracked.txt'), 'original content\r\n')
        await writeFile(join(cwd, 'removed.txt'), 'keep these bytes\n')
      },
      inspect: async (cwd) => {
        expect(await readFile(join(cwd, 'tracked.txt'))).toEqual(Buffer.from('original content\r\n'))
        expect(await readFile(join(cwd, 'removed.txt'))).toEqual(Buffer.from('keep these bytes\n'))
        await expect(readFile(join(cwd, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
        const sessionsRoot = join(cwd, '.dsh', 'sessions')
        const paths = (await readdir(sessionsRoot, { recursive: true })).filter(path => /session\.v\d+\.jsonl$/.test(path))
        expect(paths).toHaveLength(1)
        session = await readFile(join(sessionsRoot, paths[0]!), 'utf8')
      },
    })
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('Checkpoint rollback completed')
    expect(session).toContain('"name":"apply_patch"')
    expect(session).toContain('"name":"file_history"')
    expect(session).toContain('Restored 3 paths from checkpoint')
    expect(session).toContain('00000000-0000-4000-8000-000000000001')
    expect(session).toContain('"kind":"completed"')
    expect(session).not.toContain('FS_CHECKPOINT_REQUIRED')
  }, 75_000)
})
