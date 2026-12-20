import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { expect, it } from 'vitest'

it('persists actual metadata tool results through the shipped headless profile', async () => {
  const configPath = fileURLToPath(new URL('./fixtures/metadata/cordis.patch.yml', import.meta.url))
  let session = ''
  const result = await runLoaderSmoke({
    label: 'companion file metadata', tempDirPrefix: 'dsh-metadata-loader-',
    binScript: fileURLToPath(new URL('../../../../apps/cli/src/bin.ts', import.meta.url)),
    configPath, sourceImport: 'tsx/esm',
    binArgs: ['--profile', 'headless', '--patch', configPath, '--permission-mode', 'workspace-write', 'Read, annotate, inspect and clear the report metadata.'],
    tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
    processTimeoutMs: 60_000, env: { DSH_TELEMETRY_DISABLED: '1' },
    prepare: async (cwd) => { await writeFile(join(cwd, 'report.txt'), 'Revenue: 42\n') },
    inspect: async (cwd) => {
      expect(await readFile(join(cwd, 'report.txt'), 'utf8')).toBe('Revenue: 42\n')
      const root = join(cwd, '.dsh', 'sessions')
      const paths = (await readdir(root, { recursive: true })).filter(path => /session\.v\d+\.jsonl$/.test(path))
      expect(paths).toHaveLength(1)
      session = await readFile(join(root, paths[0]!), 'utf8')
    },
  })
  expect(result.stderr).toBe('')
  expect(result.stdout).toContain('Companion metadata written, read and cleared')
  expect(session).toContain('"name":"file_metadata"')
  const recorded = session.trim().split('\n').map(line => JSON.parse(line) as {
    type: string
    data?: { message?: { content?: { type: string; text?: string }[] } }
  }).filter(event => event.type === 'tool/result').slice(1).map((event) => {
    const text = event.data?.message?.content?.[0]?.text
    if (text === undefined) throw new Error('Missing persisted metadata result')
    const { path: _path, ...record } = JSON.parse(text) as Record<string, string>
    return record
  })
  expect(recorded).toEqual([
    { state: 'absent' }, { state: 'written' },
    { state: 'present', summary: 'Revenue report', index_id: 'report-17' },
    { state: 'cleared' }, { state: 'absent' },
  ])
  expect(session).toContain('Revenue report')
  expect(session).toContain('report-17')
  expect(session).toContain('"kind":"completed"')
  expect(session).not.toContain('FS_METADATA_UNAVAILABLE')
}, 75_000)
