/** Real app/Loader composition; external inference and a 50-tool HTTP MCP endpoint are the only fixtures. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { SEARCH_FIXTURE_TOOL_COUNT, startSearchMcpFixture } from './fixtures/search-server.ts'

interface SearchLoaderReport {
  readonly status: { name: string; status: { state: string; toolCount?: number } }[]
  readonly connectedStatus: SearchLoaderReport['status']
  readonly requests: { step: number; names: string[]; header: string }[]
  readonly initialPrompt: string
  readonly transcript: { name: string; text: string; isError: boolean }[]
  readonly output: string
  readonly peerNames: string[]
  readonly peerDenied: { isError: boolean; code?: string; text: string }
  readonly afterUnload: string[]
  readonly peerAfterUnload: string[]
}

const driver = fileURLToPath(new URL('./fixtures/search-loader/driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/search-loader/cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

describe('MCP tool search through a real Loader composition', () => {
  it.each(['eager', 'on-demand'] as const)('discovers, loads for the caller, logs results, and unregisters on unload (%s)', async (connectionMode) => {
    const config = await readFile(configPath, 'utf8')
    const server = await startSearchMcpFixture()
    onTestFinished(() => server.close())
    const deferred = connectionMode === 'on-demand'
    const entryPoints = [...deferred ? ['mcp__demo__connect'] : [], 'mcp__demo__load_tools', 'mcp__demo__search_tools']
    const result = await runLoaderSmoke({
      label: 'MCP tool search Loader smoke',
      tempDirPrefix: 'mcp-search-loader-',
      binScript: driver,
      libBinScript: driver,
      sourceImport: 'tsx/esm',
      configPath,
      tsconfigPath,
      env: { DSH_MCP_SEARCH_URL: server.url, DSH_MCP_CONNECTION_MODE: connectionMode },
      inspect: async (cwd) => {
        const report = JSON.parse(await readFile(join(cwd, 'search-loader-report.json'), 'utf8')) as SearchLoaderReport
        expect(report.status).toMatchObject([{ name: 'demo', status: deferred
          ? { state: 'idle' } : { state: 'connected', toolCount: SEARCH_FIXTURE_TOOL_COUNT } }])
        expect(report.connectedStatus).toMatchObject([{ name: 'demo', status: { state: 'connected', toolCount: SEARCH_FIXTURE_TOOL_COUNT } }])
        expect(report.requests.map(request => request.names)).toEqual([
          ...deferred ? [['mcp__demo__connect']] : [],
          entryPoints,
          entryPoints,
          ['mcp__demo__employee_lookup', ...entryPoints].sort(),
          ['mcp__demo__employee_lookup', ...entryPoints].sort(),
        ])
        const initial = report.requests[0]?.header
        expect(initial).toBeDefined()
        expect(initial).not.toContain('employee_lookup')
        expect(initial).not.toContain('catalog_')
        expect(initial).not.toContain('PRIVATE_SCHEMA_')
        if (deferred) expect(report.initialPrompt).not.toContain('mcp__demo__search_tools')
        else expect(report.initialPrompt).toContain('mcp__demo__search_tools')
        expect(report.initialPrompt).not.toContain('employee_lookup')
        expect(report.initialPrompt).not.toContain('catalog_')
        expect(report.initialPrompt).not.toContain('PRIVATE_SCHEMA_')
        expect(report.requests.at(-1)?.header).toContain('PRIVATE_SCHEMA_EMPLOYEE_EMAIL')
        expect(report.requests.at(-1)?.header).not.toContain('PRIVATE_SCHEMA_CATALOG_')
        expect(report.transcript.map(result => result.name)).toEqual([
          ...deferred ? ['mcp__demo__connect'] : [],
          'mcp__demo__search_tools', 'mcp__demo__load_tools', 'mcp__demo__employee_lookup',
        ])
        expect(report.transcript.every(result => !result.isError)).toBe(true)
        if (deferred) expect(report.transcript[0]?.text).toBe('Connected to MCP server demo; 50 tool definitions are available.')
        expect(JSON.parse(report.transcript[deferred ? 1 : 0]!.text)).toEqual({
          tools: [{ name: 'employee_lookup', description: 'Look up an employee by email.' }], total: 1,
        })
        expect(report.output).toBe('Employee: Ada Lovelace (ada@example.test).')
        expect(report.transcript.at(-1)?.text).toBe(report.output)
        expect(report.peerNames).toEqual(entryPoints)
        expect(report.peerDenied.isError).toBe(true)
        expect(report.peerDenied.code).toBe('UNKNOWN_TOOL')
        expect(report.peerDenied.text).toBe('Error: unknown tool "mcp__demo__employee_lookup"')
        expect(report.afterUnload).toEqual([])
        expect(report.peerAfterUnload).toEqual([])
      },
    })
    expect(result.stderr).not.toContain('UNHANDLED')
    expect(server.calls).toEqual([{ name: 'employee_lookup', email: 'ada@example.test' }])
    expect(await readFile(configPath, 'utf8'), 'Loader lifecycle leaves its source fixture unchanged').toBe(config)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
