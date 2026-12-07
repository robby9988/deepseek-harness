/** Real Loader/UIA tool/approval/Session composition with external process and model fixtures. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

interface UiaLoaderReport {
  names: string[]
  output: string
  transcript: { name: string; text: string; isError: boolean }[]
  decisions: string[]
  actions: { operation: string; snapshotId: string; elementId: string; value?: string }[]
  operations: string[]
  launches: { argv: string[]; office: boolean; uiaBackend?: 'native' | 'powershell'; electronRunAsNode?: string }[]
  started: number
  exited: number
  activeAtProviderDisposal: number
  waitsAtProviderDisposal: number
}

interface UiaFailureReport {
  warnings: string[]
  names: string[]
  operations: string[]
  started: number
  exited: number
  activeBeforeDisposal: number
  activeAtProviderDisposal: number
  waitsAtProviderDisposal: number
}

describe('UIA through the real Loader and AgentLoop', () => {
  it.each([
    { backend: 'native', failure: '', selected: 'native', nativeProbes: 1 },
    { backend: 'powershell', failure: 'provider', selected: 'powershell', nativeProbes: 0 },
    { backend: 'auto', failure: 'capability', selected: 'powershell', nativeProbes: 1 },
    { backend: 'auto', failure: 'provider', selected: 'powershell', nativeProbes: 0 },
  ])('$backend with $failure refreshes snapshots, records approvals, and joins workers', async ({ backend, failure, selected, nativeProbes }) => {
    const driver = fileURLToPath(new URL('./fixtures/uia/driver.ts', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'Windows UIA Loader composition', tempDirPrefix: 'windows-uia-loader-',
      binScript: driver, libBinScript: driver,
      configPath: fileURLToPath(new URL('./fixtures/uia/cordis.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      env: { DSH_UIA_BACKEND: backend, DSH_UIA_LOADER_FAILURE: failure },
      inspect: async (cwd) => {
        const report = JSON.parse(await readFile(join(cwd, 'uia-loader-report.json'), 'utf8')) as UiaLoaderReport
        expect(report.names.filter(name => name.startsWith('windows_uia_')))
          .toEqual(['windows_uia_invoke', 'windows_uia_set_value', 'windows_uia_snapshot'])
        expect(report.transcript.map(item => ({ name: item.name, isError: item.isError }))).toEqual([
          { name: 'windows_uia_snapshot', isError: false },
          { name: 'windows_uia_set_value', isError: false },
          { name: 'windows_uia_snapshot', isError: false },
          { name: 'windows_uia_invoke', isError: false },
        ])
        expect(report.decisions).toEqual(['allowed-once', 'allowed-once'])
        expect(report.actions).toEqual([
          { operation: 'uia_set_value', snapshotId: 'uia-snapshot-1', elementId: 'uia-snapshot-1:edit', value: '已审核 🌏' },
          { operation: 'uia_invoke', snapshotId: 'uia-snapshot-2', elementId: 'uia-snapshot-2:button' },
        ])
        expect(await readFile(join(cwd, 'uia-observed.json'), 'utf8'))
          .toBe('{"value":"已审核 🌏","invocations":1}\n')
        expect(report.operations).toEqual([
          'capabilities', ...(selected === 'powershell' && nativeProbes > 0 ? ['uia_capabilities'] : []),
          'uia_capabilities', 'uia_snapshot', 'uia_set_value', 'uia_snapshot', 'uia_invoke',
        ])
        expect(report.output).toBe('Updated the report status and invoked Apply status after separate approvals.')
        expect(report.started).toBe(selected === 'powershell' ? 3 + nativeProbes : 3)
        expect(report.exited).toBe(report.started)
        expect(report.activeAtProviderDisposal).toBe(0)
        expect(report.waitsAtProviderDisposal).toBe(report.started)
        const nativeLaunches = report.launches.filter(launch => launch.uiaBackend === 'native')
        expect(nativeLaunches).toHaveLength(selected === 'native' ? 2 : nativeProbes)
        for (const launch of nativeLaunches) {
          expect(launch.argv).toEqual(expect.arrayContaining(['--input-type=module', '--eval']))
          expect(launch.argv).not.toContain('-STA')
          expect(launch.electronRunAsNode).toBe('1')
        }
        const powershellLaunches = report.launches.filter(launch => launch.uiaBackend === 'powershell')
        expect(powershellLaunches).toHaveLength(selected === 'powershell' ? 2 : 0)
        for (const launch of powershellLaunches) {
          expect(launch.argv).toEqual(expect.arrayContaining(['powershell.exe', '-MTA', '-EncodedCommand']))
          expect(launch.argv).not.toContain('-STA')
          expect(launch.electronRunAsNode).toBeUndefined()
        }
      },
    })
    expect(result.stderr).toBe('')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each([
    { failure: 'provider', message: 'UI Automation requires a host-local subprocess provider', operations: [] },
    {
      failure: 'capability', message: 'The prebuilt Windows UIA addon could not be loaded or initialized.',
      operations: ['capabilities', 'uia_capabilities'],
    },
    {
      failure: 'invalid', message: 'Invalid native UIA capability response.',
      operations: ['capabilities', 'uia_capabilities'],
    },
  ])('refuses $failure startup and joins every probe before the provider unloads', async ({ failure, message, operations }) => {
    const driver = fileURLToPath(new URL('./fixtures/uia/failure-driver.ts', import.meta.url))
    const result = await runLoaderSmoke({
      label: `Windows UIA ${failure} failure`, tempDirPrefix: 'windows-uia-failure-',
      binScript: driver, libBinScript: driver,
      configPath: fileURLToPath(new URL('./fixtures/uia/cordis.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      env: { DSH_UIA_LOADER_FAILURE: failure, DSH_UIA_BACKEND: 'native' },
      inspect: async (cwd) => {
        const report = JSON.parse(await readFile(join(cwd, 'uia-failure-report.json'), 'utf8')) as UiaFailureReport
        expect(report.names).toEqual([])
        expect(report.warnings).toHaveLength(1)
        expect(report.warnings[0]).toContain(message)
        expect(report.operations).toEqual(operations)
        expect(report.started).toBe(operations.length)
        expect(report.exited).toBe(report.started)
        expect(report.activeBeforeDisposal).toBe(0)
        expect(report.activeAtProviderDisposal).toBe(0)
        expect(report.waitsAtProviderDisposal).toBe(report.started)
      },
    })
    expect(result.stderr).toContain('windows-desktop')
    expect(result.stderr).toContain(message)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
