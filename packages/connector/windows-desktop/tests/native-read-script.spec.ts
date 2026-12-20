/** Real Node helpers with only WinRT replaced; protocol, budgets and cleanup execute unchanged. */
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { WINDOWS_NATIVE_READ_SCRIPT } from '../src/native-read-script.ts'
import { resolveDesktopConfig } from '../src/config.ts'

const NATIVE = `
export const ocrSupported = () => true;
export const ocrWindow = (capture, options) => ({ capture, options, text: '中文 😀' });
export const notificationsAccess = () => 'denied';
export class NotificationSession {
  constructor(options) { process.stderr.write(JSON.stringify(options)); }
  close() { process.stderr.write('CLOSED'); }
}
`
function run(operation: string, args: unknown = {}, native = NATIVE, kind = 'ocr', input?: string | Buffer) {
  const settings = { ...resolveDesktopConfig({ maxResultBytes: 2048 }), kind }
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', WINDOWS_NATIVE_READ_SCRIPT,
    `data:text/javascript;base64,${Buffer.from(native).toString('base64')}`, JSON.stringify(settings)], {
    input: input ?? JSON.stringify({ id: 'read-test', operation, args }) + '\n', encoding: 'utf8', timeout: 10_000, maxBuffer: 100_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result
}
describe('native read helper', () => {
  it('passes only explicit window identity, crop and deployment budgets to OCR', () => {
    const args = { windowHandle: '101', processId: 42, region: { left: 1, top: 2, width: 3, height: 4 }, injected: 'ignored' }
    const result = run('ocr_window', args)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, value: { capture: {
      windowHandle: '101', processId: 42, region: args.region, maxImageBytes: 2_097_152,
    }, options: { maxWords: 2048, maxTextChars: 32_768 }, text: '中文 😀' } })
    expect(result.stdout).not.toContain('injected')
    expect(result.stdout).not.toContain('pngBase64')
    expect(result.stderr).toBe('')
  })
  it('reads permission without starting a subscription', () => {
    const result = run('notifications_capabilities', {}, NATIVE, 'notifications')
    expect(JSON.parse(result.stdout)).toEqual({ id: 'read-test', ok: true, value: { notifications: 'denied' } })
    expect(result.stderr).toBe('')
  })
  it('closes the subscription on input EOF', () => {
    const result = run('notifications_start', {}, NATIVE, 'notifications')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, value: { listening: true } })
    expect(result.stderr).toBe('{"maxQueued":256,"maxTextChars":32768,"maxResultBytes":1536}CLOSED')
  })
  it.each([
    ['OCR_UNAVAILABLE', 'WINDOWS_DESKTOP_UNAVAILABLE'], ['CAPTURE_ACCESS_DENIED', 'WINDOWS_DESKTOP_ACCESS_DENIED'],
    ['OCR_RESULT_LIMIT', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'], ['OCR_PROTOCOL_ERROR', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
  ])('maps %s without replaying the operation', (code, expected) => {
    const result = run('ocr_window', {}, `export const ocrWindow = () => { throw Object.assign(new Error('native failed'), { code: '${code}' }) }`)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: expected } })
  })
  it('bounds a complete text response', () => {
    const result = run('ocr_window', {}, 'export const ocrWindow = () => ({ text: \'中\'.repeat(2048) });')
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } })
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(2048)
  })
  it.each(['not JSON\n', Buffer.from([255, 10]), '{partial', '{"id":"x"}\n{"id":"y"}\n'])('rejects invalid input frames', (input) => {
    const result = run('ocr_window', {}, NATIVE, 'ocr', input)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })
})
