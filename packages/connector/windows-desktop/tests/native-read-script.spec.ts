/** Real Node helper for Windows notifications with only WinRT replaced. */
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { WINDOWS_NATIVE_READ_SCRIPT } from '../src/native-read-script.ts'
import { resolveDesktopConfig } from '../src/config.ts'

const NATIVE = `
export const notificationsAccess = () => 'denied';
export class NotificationSession {
  constructor(options) { process.stderr.write(JSON.stringify(options)); }
  next(waitMs) { return { status: 'timeout', waitMs }; }
  close() { process.stderr.write('CLOSED'); }
}
`

function run(operation: string, args: unknown = {}, native = NATIVE, kind = 'notifications', input?: string | Buffer) {
  const settings = { ...resolveDesktopConfig({ maxResultBytes: 2048 }), kind }
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', WINDOWS_NATIVE_READ_SCRIPT,
    `data:text/javascript;base64,${Buffer.from(native).toString('base64')}`, JSON.stringify(settings)], {
    input: input ?? JSON.stringify({ id: 'read-test', operation, args }) + '\n', encoding: 'utf8', timeout: 10_000, maxBuffer: 100_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result
}

describe('native notification helper', () => {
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

  it('rejects unsupported helper kinds and operations cleanly', () => {
    expect(JSON.parse(run('ocr_window', {}, NATIVE, 'ocr').stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
    expect(JSON.parse(run('ocr_window', {}, NATIVE, 'notifications').stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
  })

  it.each([
    ['NOTIFICATIONS_UNAVAILABLE', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['NOTIFICATIONS_ACCESS_DENIED', 'WINDOWS_DESKTOP_ACCESS_DENIED'],
    ['NOTIFICATIONS_RESULT_LIMIT', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'],
    ['NOTIFICATIONS_PROTOCOL_ERROR', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
  ])('maps %s without replaying the operation', (code, expected) => {
    const result = run('notifications_capabilities', {}, `export const notificationsAccess = () => { throw Object.assign(new Error('native failed'), { code: '${code}' }) }`)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: expected } })
  })

  it('bounds a complete notification response', () => {
    const result = run('notifications_capabilities', {}, 'export const notificationsAccess = () => \'x\'.repeat(2048);')
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } })
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(2048)
  })

  it.each(['not JSON\n', Buffer.from([255, 10]), '{partial', '{"id":"x"}\n{"id":"y"}\n'])('rejects invalid input frames', (input) => {
    const result = run('notifications_capabilities', {}, NATIVE, 'notifications', input)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })
})
