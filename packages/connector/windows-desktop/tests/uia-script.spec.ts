/** Real helper-process protocol tests with an external native-provider fixture. */
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import { WINDOWS_UIA_SCRIPT } from '../src/uia-script.ts'

const nativeFixture = `
const calls = [];
export class UiaSession {
  constructor(label, options) { calls.push({ operation: 'create', label, options }); }
  snapshot(options) { calls.push({ operation: 'snapshot', options }); return { controls: ['中文😀'], options }; }
  invoke(snapshotId, elementId) { calls.push({ operation: 'invoke', snapshotId, elementId }); return { completed: true }; }
  setValue(snapshotId, elementId, value) { calls.push({ operation: 'setValue', snapshotId, elementId, value }); return { completed: true }; }
  close() { process.stderr.write(JSON.stringify({ event: 'closed', calls }) + '\\n'); }
}
`

function frame(operation: string, args: unknown = {}, id = 'request'): string {
  return JSON.stringify({ id, operation, args }) + '\n'
}

function run(input: string | Buffer, moduleSource = nativeFixture, settings = {}) {
  const config = resolveDesktopConfig({ uia: { enabled: true }, enableMutations: true, ...settings })
  const result = spawnSync(process.execPath, [
    '--input-type=module', '--eval', WINDOWS_UIA_SCRIPT,
    `data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`, JSON.stringify(config),
  ], { input, encoding: 'utf8', timeout: 20_000, maxBuffer: 1_048_576, windowsHide: true })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result
}

function response(output: string): unknown {
  const lines = output.trim().split('\n')
  expect(lines).toHaveLength(1)
  return JSON.parse(lines[0] ?? '')
}

describe('native UIA JSONL helper', () => {
  it('initializes one native owner and closes it after capability discovery', () => {
    const result = run(frame('uia_capabilities'))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toEqual({ id: 'request', ok: true, value: { uia: true } })
    expect(JSON.parse(result.stderr)).toEqual({ event: 'closed', calls: [{
      operation: 'create', label: 'windows-desktop',
      options: { connectionTimeoutMs: 500, transactionTimeoutMs: 2000, snapshotTtlMs: 30000 },
    }] })
  })

  it.each([{}, { windowHandle: '0x123' }])('passes bounded snapshot options to the provider: %j', (args) => {
    const result = run(frame('uia_snapshot', args))
    expect(result.status).toBe(0)
    const options = { ...args, maxNodes: 256, maxScanNodes: 2048, maxDepth: 12, maxTextChars: 32768, maxResultBytes: 262144 - 512 }
    expect(response(result.stdout)).toEqual({ id: 'request', ok: true, value: { controls: ['中文😀'], options } })
    expect(JSON.parse(result.stderr)).toMatchObject({ event: 'closed' })
    expect(JSON.parse(result.stderr)).toHaveProperty('calls', expect.arrayContaining([{ operation: 'snapshot', options }]))
  })

  it.each(['', "'; process.exit(9); //中文😀"])('sends SetValue text literally: %j', (value) => {
    const result = run(frame('uia_set_value', { snapshotId: 'snapshot', elementId: 'element', value }))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toEqual({ id: 'request', ok: true, value: { completed: true } })
    expect(JSON.parse(result.stderr)).toMatchObject({ event: 'closed' })
    expect(JSON.parse(result.stderr)).toHaveProperty('calls', expect.arrayContaining([
      { operation: 'setValue', snapshotId: 'snapshot', elementId: 'element', value },
    ]))
  })

  it('invokes only the explicitly identified native control', () => {
    const result = run(frame('uia_invoke', { snapshotId: 'snapshot', elementId: 'element' }))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toMatchObject({ ok: true, value: { completed: true } })
    expect(JSON.parse(result.stderr)).toMatchObject({ event: 'closed' })
    expect(JSON.parse(result.stderr)).toHaveProperty('calls', expect.arrayContaining([
      { operation: 'invoke', snapshotId: 'snapshot', elementId: 'element' },
    ]))
  })

  it.each([
    ['uia_snapshot', null], ['uia_snapshot', []], ['uia_snapshot', { windowHandle: 7 }],
    ['uia_invoke', { snapshotId: 7, elementId: 'element' }],
    ['uia_invoke', { snapshotId: 'snapshot', elementId: null }],
    ['uia_set_value', { snapshotId: 'snapshot', elementId: 'element' }],
    ['uia_set_value', { snapshotId: 'snapshot', elementId: 'element', value: '\0' }],
    ['uia_set_value', { snapshotId: 'snapshot', elementId: 'element', value: 'a'.repeat(32769) }],
    ['arbitrary_script', {}],
  ])('rejects malformed %s arguments before any native operation', (operation, args) => {
    const result = run(frame(operation, args))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
    expect(JSON.parse(result.stderr)).toMatchObject({ event: 'closed', calls: [expect.objectContaining({ operation: 'create' })] })
  })

  it.each(['uia_invoke', 'uia_set_value'])('enforces disabled mutations inside %s dispatch', (operation) => {
    const result = run(frame(operation, { snapshotId: 'snapshot', elementId: 'element', value: 'text' }), nativeFixture, { enableMutations: false })
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
    expect(JSON.parse(result.stderr)).toMatchObject({ calls: [expect.objectContaining({ operation: 'create' })] })
  })

  it.each([
    ['UIA_INVALID_ARGUMENT', 'WINDOWS_DESKTOP_INVALID_ARGS'],
    ['UIA_STALE_SNAPSHOT', 'WINDOWS_DESKTOP_STALE_ELEMENT'],
    ['UIA_ELEMENT_UNAVAILABLE', 'WINDOWS_DESKTOP_STALE_ELEMENT'],
    ['UIA_NOT_ENABLED', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'],
    ['UIA_READ_ONLY', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'],
    ['UIA_PATTERN_UNSUPPORTED', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'],
    ['UIA_ACCESS_DENIED', 'WINDOWS_DESKTOP_ACCESS_DENIED'],
    ['UIA_RESULT_LIMIT', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'],
    ['UIA_TIMEOUT', 'WINDOWS_DESKTOP_TIMEOUT'],
    ['UIA_UNAVAILABLE', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['UIA_UNSUPPORTED_PLATFORM', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['UIA_DISPOSED', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['UIA_WORKER_FAILED', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['UIA_PROTOCOL_ERROR', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['UIA_OPERATION_FAILED', 'WINDOWS_DESKTOP_OPERATION_FAILED'],
    ['FOREIGN', 'WINDOWS_DESKTOP_OPERATION_FAILED'],
  ])('translates structured %s without interpreting its message', (code, expected) => {
    const provider = nativeFixture.replace("return { controls: ['中文😀'], options };", `throw Object.assign(new Error('UIA_STALE_SNAPSHOT: unrelated text'), { code: ${JSON.stringify(code)} });`)
    const result = run(frame('uia_snapshot'), provider)
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toEqual({ id: 'request', ok: false, error: { code: expected, message: 'UIA_STALE_SNAPSHOT: unrelated text' } })
  })

  it('contains an unstructured provider failure', () => {
    const result = run(frame('uia_snapshot'), nativeFixture.replace("return { controls: ['中文😀'], options };", 'throw null;'))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
  })

  it('correlates native startup failure instead of leaving an unhandled rejection', () => {
    const result = run(frame('uia_capabilities'), 'throw new Error("missing native dependency");')
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('')
    expect(response(result.stdout)).toMatchObject({ id: 'request', ok: false, error: { code: 'WINDOWS_DESKTOP_UNAVAILABLE' } })
  })

  it('applies the UTF-8 budget to the complete response', () => {
    const result = run(frame('uia_snapshot'), nativeFixture.replace("return { controls: ['中文😀'], options };", "return { text: '中'.repeat(400) };"), { maxResultBytes: 1024 })
    expect(result.status).toBe(0)
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(1024)
    expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } })
  })

  it.each([
    '{bad}\n', '\uFEFF' + frame('uia_capabilities'), 'null\n', '[]\n',
    frame('uia_capabilities', {}, ''), frame('uia_capabilities', {}, 'a'.repeat(129)),
    JSON.stringify({ id: 'request', operation: 7 }) + '\n',
    frame('uia_capabilities') + frame('uia_capabilities', {}, 'second'),
    Buffer.from([0xff, 10]),
  ])('terminates on an invalid or overlapping wire frame', (input) => {
    const result = run(input)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/Invalid UIA helper|multiple request frames|overlapping/u)
  })

  it('rejects an oversized incoming chunk before parsing', () => {
    const result = run('x'.repeat(1025), nativeFixture, { maxRequestBytes: 1024 })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('oversized input')
    expect(result.stdout).toBe('')
  })

  it('reports a partial frame at EOF and still closes the native owner', () => {
    const result = run('{partial')
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(JSON.parse(result.stderr)).toMatchObject({ event: 'closed' })
  })

  it('reports cleanup failure without claiming a clean process exit', () => {
    const result = run(frame('uia_capabilities'), nativeFixture.replace("process.stderr.write(JSON.stringify({ event: 'closed', calls }) + '\\n');", "throw new Error('close failed');"))
    expect(result.status).toBe(1)
    expect(response(result.stdout)).toMatchObject({ ok: true })
    expect(result.stderr).toContain('UIA helper cleanup failed')
  })
})
