/** Public OCR/notification entry points with only the external addon replaced. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ocrSupported, ocrWindow } from '../../../../native/system/packages/entry/src/ocr.ts'
import { notificationsAccess, NotificationSession } from '../../../../native/system/packages/entry/src/notifications.ts'

const boundary = vi.hoisted(() => ({ require: vi.fn<(path: string) => unknown>(), resolve: vi.fn<(path: string) => string>() }))
vi.mock('node:module', () => ({ createRequire: () => Object.assign(boundary.require, { resolve: boundary.resolve }) }))
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
const capture = { windowHandle: '0x65', processId: 42, maxFramePixels: 100, maxImagePixels: 100,
  maxDimension: 10, maxImageBytes: 8192, timeoutMs: 3000 }
const ocrOptions = { maxWords: 10, maxTextChars: 100 }
const notificationOptions = { maxQueued: 10, maxTextChars: 100, maxResultBytes: 2048 }
function ocrValue() { return { windowHandle: '101', processId: 42, sourceWidth: 3, sourceHeight: 3,
  region: { left: 0, top: 0, width: 3, height: 3 }, language: 'en-US', text: '你好 😀', truncated: false,
  words: [{ text: '你好', left: 0, top: 0, width: 1, height: 1 }, { text: '😀', left: 1, top: 1, width: 1, height: 1 }] } }
function event() { return { id: 7, appId: 'Allowed.App', appName: 'Allowed', createdAt: '133333333333333333', text: 'Review the report', truncated: false } }
let poll = vi.fn<(wait: number) => unknown>()
let close = vi.fn<() => unknown>()
let native = {
  ocrSupported: vi.fn<() => unknown>(), ocrWindow: vi.fn<() => unknown>(), notificationsAccess: vi.fn<() => unknown>(),
  NativeNotificationSession: vi.fn(function () { return { next: poll, close } }),
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' })
  Object.defineProperty(process, 'arch', { ...originalArch, value: 'x64' })
  poll = vi.fn(() => JSON.stringify({ status: 'event', event: event() }))
  close = vi.fn()
  native = { ocrSupported: vi.fn(() => true), ocrWindow: vi.fn(() => ({ value: ocrValue() })),
    notificationsAccess: vi.fn(() => 'allowed'), NativeNotificationSession: vi.fn(function () { return { next: poll, close } }) }
  boundary.require.mockReset().mockReturnValue(native)
  boundary.resolve.mockReset().mockReturnValue('/fixture/system-win32-x64/package.json')
})
afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  Object.defineProperty(process, 'arch', originalArch)
})

describe('local OCR public entry', () => {
  it('returns only text and detached coordinates without retaining image bytes', () => {
    const source = ocrValue()
    native.ocrWindow.mockReturnValue({ value: source })
    const result = ocrWindow(capture, ocrOptions)
    expect(result).toEqual(source)
    expect(result).not.toHaveProperty('png')
    expect(native.ocrWindow).toHaveBeenCalledExactlyOnceWith(capture, ocrOptions)
    expect(result.words).not.toBe(source.words)
    source.words[0]!.text = 'changed after return'
    expect(result.words[0]?.text).toBe('你好')
  })
  it('probes platform/OS support without capture', () => {
    expect(ocrSupported()).toBe(true)
    expect(native.ocrWindow).not.toHaveBeenCalled()
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' })
    expect(ocrSupported()).toBe(false)
    expect(notificationsAccess()).toBe('unavailable')
  })
  it.each([
    { windowHandle: '102' }, { processId: 43 }, { sourceWidth: 11 }, { sourceHeight: 0 },
    { language: '' }, { text: 'inconsistent' }, { words: [] }, { truncated: 'true' },
    { region: { left: 1, top: 0, width: 2, height: 3 } },
    { words: [{ text: '你好 😀', left: -1, top: 0, width: 1, height: 1 }] },
  ])('rejects malformed or mismatched native OCR data %j', (changes) => {
    native.ocrWindow.mockReturnValue({ value: { ...ocrValue(), ...changes } })
    expect(() => ocrWindow(capture, ocrOptions)).toThrow(expect.objectContaining({ code: 'OCR_PROTOCOL_ERROR' }))
  })
  it('rejects invalid budgets before loading the addon', () => {
    expect(() => ocrWindow({ ...capture, maxDimension: 0 }, ocrOptions)).toThrow(expect.objectContaining({ code: 'OCR_INVALID_ARGUMENT' }))
    expect(() => ocrWindow(capture, { ...ocrOptions, language: 'en\0US' })).toThrow(expect.objectContaining({ code: 'OCR_INVALID_ARGUMENT' }))
    expect(boundary.require).not.toHaveBeenCalled()
  })
  it('preserves known native failures and rejects unknown error codes', () => {
    native.ocrWindow.mockReturnValue({ error: { code: 'OCR_UNAVAILABLE', message: 'No installed language' } })
    expect(() => ocrWindow(capture, ocrOptions)).toThrow(expect.objectContaining({ code: 'OCR_UNAVAILABLE' }))
    native.ocrWindow.mockReturnValue({ error: { code: 'NATIVE_SECRET', message: 'bad' } })
    expect(() => ocrWindow(capture, ocrOptions)).toThrow(expect.objectContaining({ code: 'OCR_PROTOCOL_ERROR' }))
  })
})

describe('notification public entry', () => {
  it.each(['denied', 'unspecified', 'unavailable'])('does not subscribe without allowed permission (%s)', (status) => {
    native.notificationsAccess.mockReturnValue(status)
    expect(notificationsAccess()).toBe(status)
    expect(() => new NotificationSession(notificationOptions)).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_ACCESS_DENIED' }))
    expect(native.NativeNotificationSession).not.toHaveBeenCalled()
  })
  it('owns one bounded subscription and closes exactly once', () => {
    const session = new NotificationSession(notificationOptions)
    expect(session.next(100)).toEqual({ status: 'event', event: event() })
    expect(native.NativeNotificationSession).toHaveBeenCalledWith(JSON.stringify(notificationOptions))
    expect(poll).toHaveBeenCalledWith(100)
    session.close(); session.close()
    expect(close).toHaveBeenCalledOnce()
    expect(() => session.next(100)).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_DISPOSED' }))
  })
  it.each(['timeout', 'removed'])('returns %s without invented content', (status) => {
    const session = new NotificationSession(notificationOptions)
    poll.mockReturnValue(JSON.stringify({ status }))
    expect(session.next(100)).toEqual({ status })
    session.close()
  })
  it.each([
    'not JSON', '{}', '{"status":"event","event":{}}', '{"status":"timeout","event":{}}',
    JSON.stringify({ status: 'event', event: { ...event(), text: 'x'.repeat(101) } }),
    JSON.stringify({ status: 'event', event: { ...event(), createdAt: 133333333333333333 } }),
  ])('rejects invalid notification frames %s', (frame) => {
    const session = new NotificationSession(notificationOptions)
    poll.mockReturnValue(frame)
    expect(() => session.next(100)).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_PROTOCOL_ERROR' }))
    session.close()
  })
  it('preserves revocation and prevents further use after cleanup failure', () => {
    const session = new NotificationSession(notificationOptions)
    poll.mockReturnValue('{"error":{"code":"NOTIFICATIONS_ACCESS_DENIED","message":"revoked"}}')
    expect(() => session.next(100)).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_ACCESS_DENIED' }))
    close.mockImplementation(() => { throw new Error('unsubscribe failed') })
    expect(() =>{  session.close() }).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_CLEANUP_FAILED' }))
    expect(() => session.next(100)).toThrow(expect.objectContaining({ code: 'NOTIFICATIONS_DISPOSED' }))
  })
})
