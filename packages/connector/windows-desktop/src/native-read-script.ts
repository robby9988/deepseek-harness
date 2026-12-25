/** Bounded private JSONL helper for permission-aware Windows notification reads. */

/** Synchronous native work stays outside the Host; its managed process supplies a hard cancellation boundary. */
export const WINDOWS_NATIVE_READ_SCRIPT = String.raw`
const settings = JSON.parse(process.argv[2]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let native;
try { native = await import(process.argv[1]); } catch (error) { /* Report a bounded capability failure on request. */ }
let notifications;
let buffer = Buffer.alloc(0);

function failure(error) {
  const nativeCode = record(error) && typeof error.code === 'string' ? error.code : '';
  const suffix = nativeCode.replace(/^NOTIFICATIONS_/, '');
  const mapping = { INVALID_ARGUMENT: 'INVALID_ARGS', WINDOW_UNAVAILABLE: 'NOT_RUNNING', ACCESS_DENIED: 'ACCESS_DENIED',
    TIMEOUT: 'TIMEOUT', RESULT_LIMIT: 'OUTPUT_LIMIT', PROTOCOL_ERROR: 'PROTOCOL_ERROR', DISPOSED: 'UNAVAILABLE',
    UNAVAILABLE: 'UNAVAILABLE', UNSUPPORTED_PLATFORM: 'UNAVAILABLE', WORKER_FAILED: 'UNAVAILABLE', CLEANUP_FAILED: 'CLEANUP_FAILED' };
  return { code: 'WINDOWS_DESKTOP_' + (mapping[suffix] || 'OPERATION_FAILED'),
    message: error instanceof Error && error.message.length <= 1024 ? error.message : 'The native notification read failed.' };
}
function dispatch(request) {
  if (native === undefined) return { id: request.id, ok: false, error: { code: 'WINDOWS_DESKTOP_UNAVAILABLE', message: 'The installed notification addon could not be loaded.' } };
  try {
    if (!record(request.args)) throw new Error('Notification arguments must be an object.');
    if (settings.kind !== 'notifications') throw new Error('Unsupported native desktop read capability.');
    let value;
    if (request.operation === 'notifications_capabilities') value = { notifications: native.notificationsAccess() };
    else if (request.operation === 'notifications_start') {
      if (notifications !== undefined) throw new Error('Notification subscription already started.');
      notifications = new native.NotificationSession({ maxQueued: settings.notifications.maxQueued,
        maxTextChars: settings.maxTextChars, maxResultBytes: settings.maxResultBytes - 512 });
      value = { listening: true };
    } else if (request.operation === 'notifications_next') {
      if (notifications === undefined) throw new Error('Notification subscription has not started.');
      value = notifications.next(settings.notifications.waitMs);
    } else if (request.operation === 'notifications_close') {
      notifications?.close(); notifications = undefined; value = { closed: true };
    } else throw new Error('Unsupported notification operation.');
    return { id: request.id, ok: true, value };
  } catch (error) { return { id: request.id, ok: false, error: failure(error) }; }
}
process.stdin.on('data', chunk => {
  if (buffer.length + chunk.length > settings.maxRequestBytes) { process.stderr.write('Desktop read request exceeded its byte limit.\n'); process.exit(1); }
  buffer = Buffer.concat([buffer, chunk]);
  const end = buffer.indexOf(10);
  if (end < 0) return;
  if (end + 1 !== buffer.length) { process.stderr.write('Multiple desktop read frames.\n'); process.exit(1); }
  let request;
  try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, end))); }
  catch (error) { process.stderr.write('Invalid desktop read JSON.\n'); process.exit(1); }
  buffer = Buffer.alloc(0);
  if (!record(request) || typeof request.id !== 'string' || request.id.length < 1 || request.id.length > 128 || typeof request.operation !== 'string') {
    process.stderr.write('Invalid desktop read envelope.\n'); process.exit(1);
  }
  let response = JSON.stringify(dispatch(request)) + '\n';
  if (Buffer.byteLength(response, 'utf8') > settings.maxResultBytes) response = JSON.stringify({ id: request.id, ok: false,
    error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message: 'Desktop read response exceeded the complete frame budget.' } }) + '\n';
  process.stdout.write(response);
});
process.stdin.on('end', () => {
  try { notifications?.close(); } catch (error) { process.stderr.write('Notification subscription cleanup failed.\n'); process.exitCode = 1; }
  if (buffer.length !== 0) process.exitCode = 1;
});
`
