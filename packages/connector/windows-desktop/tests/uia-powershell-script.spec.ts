import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WINDOWS_UIA_POWERSHELL_SCRIPT } from '../src/uia-powershell-script.ts'

const systemPowerShell = process.platform === 'win32'
  ? win32.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : undefined
if (systemPowerShell !== undefined && !win32.isAbsolute(systemPowerShell)) {
  throw new Error('UIA worker tests require SystemRoot to locate Windows PowerShell 5.1.')
}
const candidates = systemPowerShell === undefined ? ['pwsh'] : [systemPowerShell, 'pwsh.exe']
const available = candidates.filter((executable) => {
  const probe = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8', timeout: 10_000,
  })
  if (probe.status === 0) {
    if (executable === systemPowerShell && !/^5\.1(?:\.|$)/u.test(probe.stdout.trim())) {
      throw new Error('The system Windows PowerShell must report version 5.1.')
    }
    return true
  }
  if (executable !== systemPowerShell && probe.error !== undefined && 'code' in probe.error && probe.error.code === 'ENOENT') return false
  throw new Error('Cannot run UIA PowerShell tests: ' + probe.stderr, { cause: probe.error })
})
const fixture = readFileSync(new URL('./fixtures/uia-powershell/desktop.ps1', import.meta.url), 'utf8')
const bootstrap = "$ErrorActionPreference='Stop'; [Console]::InputEncoding=New-Object Text.UTF8Encoding($false,$true); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))"
const defaults = {
  uia: { maxNodes: 32, maxScanNodes: 64, maxDepth: 8, snapshotTtlMs: 60_000 },
  maxTextChars: 64, maxRequestBytes: 4096, maxResultBytes: 16_384, enableMutations: true,
}
type Settings = typeof defaults
type SettingsPatch = Partial<Omit<Settings, 'uia'>> & { uia?: Partial<Settings['uia']> }

function request(operation: string, args: Record<string, unknown> = {}, id = operation): object {
  return { id, operation, args, limits: {} }
}
const target = { snapshotId: 'fixture.1', elementId: 'fixture.1.3' }

describe.skipIf(available.length === 0).each(available.length === 0 ? ['pwsh'] : available)('PowerShell UIA protocol (%s)', (executable) => {
  function execute(input: Buffer, settings: SettingsPatch = {}, changes = '', platformFixture = fixture) {
    const config = { ...defaults, ...settings, uia: { ...defaults.uia, ...settings.uia } }
    const prefix = "$settings = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      Buffer.from(JSON.stringify(config)).toString('base64') + "')));\n"
    const program = prefix + WINDOWS_UIA_POWERSHELL_SCRIPT.replace(
      '\n# UIA request loop.',
      '\n' + platformFixture + '\n' + changes + '\n# UIA request loop.',
    )
    const result = spawnSync(executable, [
      '-NoProfile', '-NonInteractive', ...(process.platform === 'win32' ? ['-MTA'] : []),
      '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64'),
    ], {
      input: Buffer.concat([Buffer.from(Buffer.from(program).toString('base64') + '\n'), input]),
      encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    })
    const output: unknown[] = result.stdout.trim().length === 0
      ? [] : result.stdout.trim().split(/\r?\n/u).map((line: string): unknown => JSON.parse(line))
    return { ...result, output }
  }

  function run(requests: readonly object[], settings: SettingsPatch = {}, changes = ''): unknown[] {
    const result = execute(Buffer.from(requests.map(item => JSON.stringify(item) + '\n').join('')), settings, changes)
    expect(result.error, result.stderr).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    return result.output
  }

  it('runs the real bounded traversal and returns only whitelisted control fields', () => {
    const output = run([request('uia_capabilities'), request('uia_snapshot', { windowHandle: '42' })])
    expect(output[0]).toEqual({ id: 'uia_capabilities', ok: true, value: { uia: true } })
    const fields = { automationId: '', className: 'FakeControl', enabled: true, offscreen: false, password: false, bounds: { left: 10, top: -20, width: 80, height: 50 }, patterns: [] }
    const parent = { ...fields, parentId: 'fixture.1.1' }
    expect(output[1]).toEqual({
      id: 'uia_snapshot', ok: true, value: {
        snapshotId: 'fixture.1', windowHandle: '0x2a', processId: 7, truncated: false, reasons: [],
        nodes: [
          { ...fields, id: 'fixture.1.1', name: 'Window', controlType: 50032 },
          { ...parent, id: 'fixture.1.3', name: 'Submit', controlType: 50000, patterns: ['invoke'] },
          { ...parent, id: 'fixture.1.4', name: 'Editor', controlType: 50004, patterns: ['value'] },
          { ...parent, id: 'fixture.1.5', name: 'Password', controlType: 50004, password: true, patterns: ['value'] },
          { ...parent, id: 'fixture.1.6', name: 'Read only', controlType: 50004, patterns: ['value'] },
          { ...parent, id: 'fixture.1.7', name: 'Disabled', controlType: 50000, enabled: false, patterns: ['invoke'] },
          { ...parent, id: 'fixture.1.8', name: 'Broken', controlType: 50000, patterns: ['invoke'] },
          { ...parent, id: 'fixture.1.9', name: '', controlType: 50020 },
        ],
      },
    })
  })

  it('consumes an identity once before revalidation and action', () => {
    const output = run([
      request('uia_snapshot'), request('uia_invoke', target, 'first'), request('uia_invoke', target, 'again'),
    ])
    expect(output[1]).toEqual({ id: 'first', ok: true, value: { completed: true } })
    expect(output[2]).toMatchObject({ id: 'again', ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
  })

  it.each([
    ['timestamp', '2026-12-06T12:34:56.1234567+08:00', 'fixture.1.4'],
    ['empty', '', 'fixture.1.4'],
    ['password', 'private value', 'fixture.1.5'],
  ])('preserves %s text and returns no value or credential contents', (_label, value, elementId) => {
    const expected = Buffer.from(value).toString('base64')
    const output = run([
      request('uia_snapshot'), request('uia_set_value', { ...target, elementId, value }),
    ], {}, "$script:expectedValue = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + expected + "'))")
    expect(output[1]).toEqual({ id: 'uia_set_value', ok: true, value: { completed: true } })
    if (value !== '') expect(JSON.stringify(output)).not.toContain(value)
  })

  it.each([
    ['disabled', 'uia_invoke', 'fixture.1.7', undefined],
    ['read-only', 'uia_set_value', 'fixture.1.6', 'value'],
    ['unsupported', 'uia_invoke', 'fixture.1.4', undefined],
  ])('rejects %s controls and consumes the attempted snapshot', (_label, operation, elementId, value) => {
    const args = { ...target, elementId, ...(value === undefined ? {} : { value }) }
    const output = run([request('uia_snapshot'), request(operation, args, 'denied'), request(operation, args, 'again')])
    expect(output[1]).toMatchObject({ id: 'denied', ok: false, error: { code: 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' } })
    expect(output[2]).toMatchObject({ id: 'again', ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
  })

  it('does not replay a provider failure or classify a dispatched failure as safe to retry', () => {
    const args = { ...target, elementId: 'fixture.1.8' }
    const output = run([request('uia_snapshot'), request('uia_invoke', args, 'failed'), request('uia_invoke', args, 'again')])
    expect(output[1]).toMatchObject({
      id: 'failed', ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' },
    })
    expect(output[1]).toHaveProperty('error.message', expect.stringContaining('effect is unknown'))
    expect(output[2]).toMatchObject({ id: 'again', ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
  })

  it('compares snapshot and element identities with ordinal case sensitivity', () => {
    const output = run([
      request('uia_snapshot'),
      request('uia_invoke', { ...target, snapshotId: 'FIXTURE.1' }, 'snapshot-case'),
      request('uia_invoke', { ...target, elementId: 'FIXTURE.1.3' }, 'element-case'),
      request('uia_invoke', target, 'correct'),
    ])
    for (const response of output.slice(1, 3)) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
    expect(output[3]).toEqual({ id: 'correct', ok: true, value: { completed: true } })
  })

  it('invalidates previous identities when the replacement snapshot fails', () => {
    const changes = [
      'function Get-UiaRoot($handle) {',
      '    $script:rootReads++',
      "    if ($script:rootReads -gt 1) { throw 'The window was closed.' }",
      "    return @{ element = $script:root; handle = '0x2a'; processId = 7 }",
      '}',
    ].join('\n')
    const output = run([request('uia_snapshot'), request('uia_snapshot', {}, 'replacement'), request('uia_invoke', target)], {}, changes)
    expect(output[1]).toMatchObject({ id: 'replacement', ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
    expect(output[2]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
  })

  it('checks the TTL from a monotonic timestamp before action', () => {
    const changes = [
      'function Initialize-UiaDesktop {',
      '    if ($null -ne $script:uiaSnapshot) {',
      '        $script:uiaSnapshot.started = [Diagnostics.Stopwatch]::GetTimestamp() - [Diagnostics.Stopwatch]::Frequency * 61',
      '    }',
      '}',
      "function Assert-UiaTarget($snapshot, $target) { throw 'An expired target was validated.' }",
    ].join('\n')
    const output = run([request('uia_snapshot'), request('uia_invoke', target)], {}, changes)
    expect(output[1]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
    expect(output[1]).toHaveProperty('error.message', expect.stringContaining('expired'))
  })

  it.each([
    ['maxNodes', { maxNodes: 1 }, 'max_nodes', 1],
    ['maxScanNodes', { maxScanNodes: 2 }, 'max_scan_nodes', 1],
    ['maxDepth', { maxDepth: 1 }, 'max_depth', 7],
  ] as const)('reports %s without treating a partial tree as complete', (_label, uia, reason, count) => {
    const output = run([request('uia_snapshot')], { uia })
    expect(output[0]).toMatchObject({ ok: true, value: { truncated: true } })
    expect(output[0]).toHaveProperty('value.reasons', expect.arrayContaining([reason]))
    expect(output[0]).toHaveProperty('value.nodes', expect.any(Array))
    expect(output[0]).toHaveProperty('value.nodes.length', count)
  })

  it('stops lazy navigation when the scan budget is exhausted', () => {
    const changes = [
      'function Get-UiaFirstChild($element) {',
      "    if ($element -ne $script:root) { throw 'Traversal ran past the scan budget.' }",
      '    return $script:decorative',
      '}',
      "function Get-UiaNextSibling($element) { throw 'Sibling read exceeded the scan budget.' }",
    ].join('\n')
    const output = run([request('uia_snapshot')], { uia: { maxScanNodes: 2 } }, changes)
    expect(output[0]).toMatchObject({ ok: true, value: { truncated: true, reasons: ['max_scan_nodes'] } })
  })

  it('truncates UTF-16 text without splitting a surrogate pair', () => {
    const changes = "$script:root.Cached.Name = 'A' + [char]0xD83D + [char]0xDE00 + 'B'"
    const output = run([request('uia_snapshot')], { maxTextChars: 2 }, changes)
    expect(output[0]).toHaveProperty('value.nodes.0.name', 'A')
    expect(output[0]).toHaveProperty('value.reasons', ['max_text_chars'])
  })

  it('bounds the complete UTF-8 reply and rejects identities trimmed from it', () => {
    const output = run([request('uia_snapshot'), request('uia_invoke', target)], { maxResultBytes: 1024 })
    expect(output[0]).toMatchObject({ ok: true, value: { truncated: true, reasons: ['max_result_bytes'] } })
    expect(Buffer.byteLength(JSON.stringify(output[0]) + '\n')).toBeLessThanOrEqual(1024)
    expect(output[0]).toHaveProperty('value.nodes.length', 1)
    expect(output[1]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
  })

  it('does not allow request limits to enlarge the startup output budget', () => {
    const output = run([{ ...request('uia_snapshot'), limits: { maxResultBytes: 16_777_216 } }], { maxResultBytes: 1024 })
    expect(output[0]).toHaveProperty('value.reasons', ['max_result_bytes'])
    expect(Buffer.byteLength(JSON.stringify(output[0]) + '\n')).toBeLessThanOrEqual(1024)
  })

  it.each(['0', '-1', '0X12', '0x', '1.2', ' 42', '18446744073709551616'])('rejects malformed pointer %s before reading a window', (windowHandle) => {
    const output = run([request('uia_snapshot', { windowHandle })], {}, "function Get-UiaRoot($handle) { throw 'A malformed pointer reached Windows.' }")
    expect(output[0]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
  })

  it('preserves a full-width window pointer without JSON number conversion', () => {
    const output = run([request('uia_snapshot', { windowHandle: '18446744073709551615' })])
    expect(output[0]).toHaveProperty('value.windowHandle', '0xffffffffffffffff')
  })

  it('maps an empty rectangle to zero bounds and rejects other non-finite coordinates', () => {
    const empty = run([request('uia_snapshot')], {}, '$script:root.Cached.BoundingRectangle.IsEmpty = $true')
    expect(empty[0]).toHaveProperty('value.nodes.0.bounds', { left: 0, top: 0, width: 0, height: 0 })
    const invalid = run([request('uia_snapshot')], {}, '$script:root.Cached.BoundingRectangle.Left = [double]::PositiveInfinity')
    expect(invalid[0]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
  })

  it('enforces mutation opt-in inside the worker', () => {
    const output = run([request('uia_snapshot'), request('uia_invoke', target)], { enableMutations: false })
    expect(output[1]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
  })

  it('rejects invalid values and unexpected arguments before an attempted action', () => {
    const output = run([
      request('uia_snapshot'),
      request('uia_set_value', { ...target, value: null }, 'null'),
      request('uia_set_value', { ...target, value: '\0' }, 'nul'),
      request('uia_invoke', { ...target, approved: true }, 'extra'),
      request('uia_invoke', target, 'valid'),
    ])
    for (const response of output.slice(1, 4)) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
    expect(output[4]).toEqual({ id: 'valid', ok: true, value: { completed: true } })
  })

  it('counts exact UTF-8 frame bytes including the newline', () => {
    const input = Buffer.from(JSON.stringify(request('uia_set_value', { ...target, value: '😀中文' })) + '\n')
    const exact = execute(input, { maxRequestBytes: input.length })
    expect(exact.status, exact.stderr).toBe(0)
    expect(exact.output).toHaveLength(1)
    expect(exact.output[0]).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_ELEMENT' } })
    const oversized = execute(input, { maxRequestBytes: input.length - 1 })
    expect(oversized.status).not.toBe(0)
    expect(oversized.output).toEqual([])
  })

  it('rejects invalid UTF-8 and incomplete JSONL frames', () => {
    const malformed = Buffer.concat([Buffer.from('{"id":"x","operation":"uia_capabilities","args":{"text":"'), Buffer.from([0xff]), Buffer.from('"},"limits":{}}\n')])
    const invalid = execute(malformed)
    expect(invalid.status).not.toBe(0)
    expect(invalid.output).toEqual([])
    const incomplete = execute(Buffer.from(JSON.stringify(request('uia_capabilities'))))
    expect(incomplete.status).not.toBe(0)
    expect(incomplete.output).toEqual([])
  })

  it.skipIf(process.platform !== 'win32' || executable !== systemPowerShell)('loads the actual Windows managed UIA assemblies in MTA', () => {
    const result = execute(Buffer.from(JSON.stringify(request('uia_capabilities')) + '\n'), {}, '', '')
    expect(result.error, result.stderr).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.output).toEqual([{ id: 'uia_capabilities', ok: true, value: { uia: true } }])
  })
})
