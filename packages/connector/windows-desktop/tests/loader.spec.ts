/** Assembled Loader and AgentLoop evidence with only model and Windows I/O mocked. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

interface DesktopLoaderReport {
  names: string[]
  output: string
  transcript: { type: string; name: string; text: string; isError: boolean }[]
  operations: string[]
  started: number
  exited: number
  activeAtProviderDisposal: number
  waitsAtProviderDisposal: number
  launches: string[][]
}

describe('Windows desktop through the real Loader and AgentLoop', () => {
  it('offers read tools to the model, logs its result and awaits every worker exit', async () => {
    const driver = fileURLToPath(new URL('./fixtures/loader/driver.ts', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'windows-desktop Loader composition',
      tempDirPrefix: 'windows-desktop-loader-',
      binScript: driver,
      libBinScript: driver,
      configPath: fileURLToPath(new URL('./fixtures/loader/cordis.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      inspect: async (cwd) => {
        const report = JSON.parse(await readFile(join(cwd, 'desktop-loader-report.json'), 'utf8')) as DesktopLoaderReport
        expect(report.names).toEqual([
          'windows_desktop_query', 'windows_excel_read', 'windows_office_list', 'windows_word_outline',
        ])
        expect(report.transcript).toHaveLength(1)
        expect(report.transcript[0]).toMatchObject({ type: 'tool/result', name: 'windows_desktop_query', isError: false })
        const rendered = report.transcript[0]?.text ?? ''
        expect(JSON.parse(rendered)).toEqual({ query: 'processes', items: [{ processId: 42, name: 'EXCEL' }], truncated: false })
        expect(report.output).toBe(`Observed desktop processes: ${rendered}`)
        expect(report.operations).toEqual(['capabilities', 'system_query'])
        expect(report.started).toBe(2)
        expect(report.exited).toBe(report.started)
        expect(report.activeAtProviderDisposal).toBe(0)
        expect(report.waitsAtProviderDisposal).toBe(report.started)
        for (const argv of report.launches) {
          expect(argv).toEqual(expect.arrayContaining(['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand']))
        }
      },
    })
    expect(result.stderr).not.toContain('UNHANDLED')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
