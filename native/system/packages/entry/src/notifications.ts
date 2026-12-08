/** Permission-aware Windows notification subscriptions; synchronous waits belong in an isolated helper. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** OS permission; this module never opens a consent prompt. */
export type NotificationAccess = 'allowed' | 'denied' | 'unspecified' | 'unavailable'
/** Queue, decoded UTF-16 text, and complete JSON response limits. */
export interface NotificationOptions { maxQueued: number; maxTextChars: number; maxResultBytes: number }
/** Newly added toast; creation time is the exact Windows 100ns tick value since 1601. */
export interface WindowsNotification {
  id: number
  appId: string
  appName: string
  createdAt: string
  text: string
  truncated: boolean
}
/** No event, a removed-before-read event, or one bounded toast. */
export type NotificationPoll = { status: 'timeout' | 'removed' } | { status: 'event'; event: WindowsNotification }
/** A native subscription, permission, input, queue, or protocol failure. */
export class NotificationError extends Error {
  override readonly name = 'NotificationError'
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options) }
}
interface NativeSession { next(waitMs: number): unknown; close(): unknown }
interface Binding { notificationsAccess(): unknown; NativeNotificationSession: new (options: string) => NativeSession }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function binding(value: unknown): value is Binding {
  return object(value) && typeof value.notificationsAccess === 'function' && typeof value.NativeNotificationSession === 'function'
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}
function load(): Binding {
  if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new NotificationError('NOTIFICATIONS_UNAVAILABLE', 'Notification listening requires Windows x64 or arm64.')
  }
  let value: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    value = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) { throw new NotificationError('NOTIFICATIONS_UNAVAILABLE', 'The notification addon could not be loaded.', { cause }) }
  if (!binding(value)) throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'The addon has no compatible notification interface.')
  return value
}

/**
 * Read OS access without requesting permission or reading notification content.
 * @returns allowed, denied, unspecified, or unavailable in this execution world.
 */
export function notificationsAccess(): NotificationAccess {
  if (process.platform !== 'win32') return 'unavailable'
  const value = load().notificationsAccess()
  if (value !== 'allowed' && value !== 'denied' && value !== 'unspecified' && value !== 'unavailable') {
    throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'The addon returned an invalid permission status.')
  }
  return value
}

/** Persistent native subscription; one owner drains and closes it before its helper exits. */
export class NotificationSession {
  private readonly native: NativeSession
  private readonly options: NotificationOptions
  private closed = false
  constructor(options: NotificationOptions) {
    if (!object(options) || !integer(options.maxQueued, 1, 4096) || !integer(options.maxTextChars, 1, 1_000_000)
      || !integer(options.maxResultBytes, 1024, 16_777_216)) {
      throw new NotificationError('NOTIFICATIONS_INVALID_ARGUMENT', 'Invalid notification queue or output limits.')
    }
    this.options = { maxQueued: options.maxQueued, maxTextChars: options.maxTextChars, maxResultBytes: options.maxResultBytes }
    const module = load()
    if (module.notificationsAccess() !== 'allowed') {
      throw new NotificationError('NOTIFICATIONS_ACCESS_DENIED', 'The user has not granted notification access.')
    }
    try { this.native = new module.NativeNotificationSession(JSON.stringify(this.options)) }
    catch (cause) { throw new NotificationError('NOTIFICATIONS_UNAVAILABLE', 'Windows could not create the notification subscription.', { cause }) }
  }

  /**
   * Wait for the next added toast; checks OS permission on both sides of the wait.
   * @param waitMs - 1..30000 milliseconds; the managed process deadline remains the hard stop.
   * @returns a new toast, timeout, or a toast removed before it could be read.
   */
  next(waitMs: number): NotificationPoll {
    if (this.closed) throw new NotificationError('NOTIFICATIONS_DISPOSED', 'Notification subscription is closed.')
    if (!integer(waitMs, 1, 30_000)) throw new NotificationError('NOTIFICATIONS_INVALID_ARGUMENT', 'Invalid notification wait.')
    const raw = this.native.next(waitMs)
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > this.options.maxResultBytes) {
      throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'The addon returned an invalid notification frame.')
    }
    let value: unknown
    try { value = JSON.parse(raw) }
    catch (cause) { throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'The notification frame is not JSON.', { cause }) }
    if (!object(value)) throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'Invalid notification response.')
    if (value.error !== undefined) {
      if (value.status !== undefined || !object(value.error) || typeof value.error.code !== 'string'
        || !/^NOTIFICATIONS_(?:ACCESS_DENIED|INVALID_ARGUMENT|DISPOSED|RESULT_LIMIT|WORKER_FAILED|OPERATION_FAILED)$/.test(value.error.code)
        || typeof value.error.message !== 'string' || value.error.message.length > 1024) {
        throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'Invalid notification error response.')
      }
      throw new NotificationError(value.error.code, value.error.message)
    }
    if (value.status === 'timeout' || value.status === 'removed') {
      if (value.event !== undefined) throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'Unexpected notification content.')
      return { status: value.status }
    }
    const event = value.event
    if (value.status !== 'event' || !object(event) || !integer(event.id, 0, 0xffffffff)
      || typeof event.appId !== 'string' || event.appId.length > 512 || typeof event.appName !== 'string' || event.appName.length > 512
      || typeof event.createdAt !== 'string' || !/^-?\d{1,20}$/.test(event.createdAt)
      || typeof event.text !== 'string' || event.text.length > this.options.maxTextChars || typeof event.truncated !== 'boolean') {
      throw new NotificationError('NOTIFICATIONS_PROTOCOL_ERROR', 'Invalid notification metadata or text.')
    }
    return { status: 'event', event: { id: event.id, appId: event.appId, appName: event.appName,
      createdAt: event.createdAt, text: event.text, truncated: event.truncated } }
  }

  /** Unsubscribe and join the native owner. A failed close requires terminating the owning helper. */
  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.native.close() }
    catch (cause) { throw new NotificationError('NOTIFICATIONS_CLEANUP_FAILED', 'Notification unsubscribe or thread settlement failed.', { cause }) }
  }
}
