/** Cross-platform real composition; external Windows process I/O is the explicit substitute. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { CREDENTIAL_SENTINEL, FINAL } from './fixtures/loader/scenario.ts'

interface Report {
  constrained: boolean
  warmup?: string
  restarted?: string
  output: string
  initialPrompt: string
  headers: { names: string[]; header: string }[]
  transcript: { name: string; text: string; isError: boolean }[]
  nested: { name: string; parentCallId: string; rootCallId: string; subCallId: string; isError?: boolean }[]
  approvals: { type: string; data: { id: string; callId?: string; toolName?: string; outcome?: string } }[]
  loadedNames: string[]
  peerNames: string[]
  peerDenied?: string
  idleRejected: boolean
  afterLeaseLoss?: string
  afterReset?: string
  afterBridgeUnload: { ownerTerminals: number; peerTerminals: number; relayClosed: boolean[]; directoryAvailable: boolean }
  afterUnload: string[]
  peerAfterUnload: string[]
  calls: { name: string; email: string }[]
  resourceReads: string[]
  httpHeaders: string[]
  answers: string[]
  shellInput: string[]
  relayInput: string[]
  responses: unknown[]
  spawnEnvironments: unknown[]
  terminalCount: number
}

const configPath = fileURLToPath(new URL('./fixtures/loader/cordis.yml', import.meta.url))
const driver = fileURLToPath(new URL('./fixtures/loader/driver.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const entryPoints = [
  'list_mcp_resource_templates', 'list_mcp_resources', 'mcp__demo__load_tools', 'mcp__demo__search_tools', 'pwsh', 'read_mcp_resource',
]

async function run(language: string, inspect: (report: Report) => void): Promise<void> {
  const config = await readFile(configPath, 'utf8')
  const result = await runLoaderSmoke({
    label: `PowerShell MCP ${language} composition`, tempDirPrefix: 'mcp-pwsh-loader-',
    binScript: driver, libBinScript: driver, configPath, tsconfigPath, sourceImport: 'tsx/esm',
    env: { DSH_MCP_PWSH_FIXTURE_LANGUAGE: language },
    inspect: async (cwd) => { inspect(JSON.parse(await readFile(join(cwd, 'mcp-pwsh-loader-report.json'), 'utf8')) as Report) },
  })
  expect(result.stderr).not.toContain('UNHANDLED')
  expect(await readFile(configPath, 'utf8')).toBe(config)
}

describe('MCP filesystem discovery through the real Loader and AgentLoop', () => {
  it('reads bounded metadata, loads for the next step, approves and audits nested calls, and revokes leases on unload', async () => {
    await run('FullLanguage', (report) => {
      expect(report.warmup).toBe('fixture-ok')
      expect(report.restarted).toContain('PowerShell was restarted to enable MCP discovery')
      expect(report.output).toBe(FINAL)
      expect(report.initialPrompt).toContain('Find-McpTool')
      expect(report.headers[0]?.names).toEqual(entryPoints)
      expect(report.headers[0]?.header).not.toContain('PRIVATE_SCHEMA')
      expect(report.headers[0]?.header).not.toContain('employee_lookup')
      expect(report.loadedNames).toEqual([...entryPoints, 'mcp__demo__employee_lookup'].sort())
      expect(report.peerNames).toEqual(entryPoints)
      expect(report.peerDenied).toContain('MCP_PWSH_TOOL_UNAVAILABLE')
      expect(report.transcript.map(result => result.name)).toEqual([
        'pwsh', 'pwsh', 'pwsh', 'pwsh', 'pwsh', 'mcp__demo__load_tools', 'pwsh', 'pwsh',
      ])
      expect(report.transcript.every(result => !result.isError)).toBe(true)
      expect(report.transcript[4]?.text).toContain('MCP_PWSH_TOOL_UNAVAILABLE')
      expect(report.nested.map(call => call.name)).toEqual(['mcp__demo__employee_lookup', 'read_mcp_resource'])
      expect(report.nested.every(call => !call.isError)).toBe(true)
      expect(report.nested.map(call => call.parentCallId)).toEqual(['invoke', 'resource'])
      expect(report.nested.every(call => call.subCallId.startsWith(`${call.parentCallId}:mcp-pwsh:`))).toBe(true)
      expect(report.approvals.map(event => event.type)).toEqual(['approval/asked', 'approval/decided', 'approval/asked', 'approval/decided'])
      expect(report.approvals.filter(event => event.type === 'approval/asked').map(event => event.data.callId))
        .toEqual(report.nested.map(call => call.subCallId))
      expect(report.approvals.filter(event => event.type === 'approval/decided').map(event => event.data.outcome)).toEqual(['allowed-once', 'allowed-once'])
      expect(report.calls).toEqual([{ name: 'employee_lookup', email: 'ada@example.test' }])
      expect(report.resourceReads).toEqual(['memo://handbook'])
      expect(report.answers).toEqual(['mcp__demo__employee_lookup', 'read_mcp_resource'])
      expect(report.httpHeaders.length).toBeGreaterThan(0)
      expect(report.httpHeaders.every(header => header === `Bearer ${CREDENTIAL_SENTINEL}`)).toBe(true)
      for (const shellSurface of [report.shellInput, report.relayInput, report.responses, report.spawnEnvironments]) {
        expect(JSON.stringify(shellSurface)).not.toContain(CREDENTIAL_SENTINEL)
      }
      expect(report.idleRejected).toBe(true)
      expect(report.afterLeaseLoss).toContain('MCP connection was lost')
      expect(report.afterReset).toBe('fixture-ok')
      expect(report.terminalCount).toBe(4)
      expect(report.afterBridgeUnload).toEqual({
        ownerTerminals: 0, peerTerminals: 0, relayClosed: [true, true, true], directoryAvailable: false,
      })
      expect(report.afterUnload).toEqual(['pwsh'])
      expect(report.peerAfterUnload).toEqual(['pwsh'])
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the original MCP search/load path and plain PowerShell usable in constrained language mode', async () => {
    await run('ConstrainedLanguage', (report) => {
      expect(report.output).toBe('Employee: Ada Lovelace (ada@example.test).')
      expect(report.transcript[0]?.text).toContain('MCP filesystem discovery is unavailable')
      expect(report.transcript.map(result => result.name)).toEqual(['pwsh', 'mcp__demo__search_tools', 'mcp__demo__load_tools', 'mcp__demo__employee_lookup'])
      expect(report.calls).toEqual([{ name: 'employee_lookup', email: 'ada@example.test' }])
      expect(report.approvals).toEqual([])
      expect(report.nested).toEqual([])
      expect(report.spawnEnvironments).toEqual([])
      expect(report.afterReset).toBe('fixture-ok')
      expect(report.afterBridgeUnload.ownerTerminals).toBe(0)
      expect(report.afterUnload).toEqual(['pwsh'])
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
