/** Private Node helper script for isolated Windows UI Automation operations. */
export const WIN32_UIA_WORKER_SCRIPT = String.raw`
const settings = JSON.parse(process.argv[2]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let session;
let buffer = Buffer.alloc(0);
let busy = false;
let ended = false;
const ready = import(process.argv[1]).then(module => {
  session = new module.UiaSession('device-win32', {
    connectionTimeoutMs: settings.uia.connectionTimeoutMs,
    transactionTimeoutMs: settings.uia.transactionTimeoutMs,
    snapshotTtlMs: settings.uia.snapshotTtlMs,
  });
}).catch(cause => {
  process.exitCode = 1;
  const error = new Error('The installed Windows UI Automation addon could not be initialized.', { cause });
  error.code = 'UIA_UNAVAILABLE';
  throw error;
});
void ready.catch(() => { /* Reported on the first correlated request. */ });

function invalid(message) {
  const error = new Error(message);
  error.code = 'UIA_INVALID_ARGUMENT';
  throw error;
}

function finish() {
  try { if (session !== undefined) session.close(); }
  catch (error) { process.stderr.write('UIA helper cleanup failed: ' + String(error) + '\n'); process.exitCode = 1; }
}

async function dispatch(request) {
  try {
    await ready;
    if (!record(request.args)) invalid('UIA arguments must be an object.');
    const args = request.args;
    let value;
    switch (request.operation) {
      case 'uia_capabilities':
        value = { uia: true };
        break;
      case 'uia_snapshot':
        value = session.snapshot({
          ...(typeof args.windowHandle === 'string' ? { windowHandle: args.windowHandle } : {}),
          maxNodes: settings.uia.maxNodes,
          maxScanNodes: settings.uia.maxScanNodes,
          maxDepth: settings.uia.maxDepth,
          maxTextChars: settings.maxTextChars,
          maxResultBytes: settings.maxResultBytes - 512,
        });
        break;
      case 'uia_invoke':
        value = session.invoke(args.snapshotId, args.elementId);
        break;
      case 'uia_set_value':
        value = session.setValue(args.snapshotId, args.elementId, args.value);
        break;
      case 'uia_toggle':
        value = session.toggle(args.snapshotId, args.elementId);
        break;
      case 'uia_select':
        value = session.select(args.snapshotId, args.elementId);
        break;
      case 'uia_expand_collapse':
        value = session.expandCollapse(args.snapshotId, args.elementId, args.expand);
        break;
      case 'uia_scroll':
        value = session.scroll(args.snapshotId, args.elementId, args.direction, args.amount);
        break;
      case 'uia_window_op':
        value = session.windowOp(args.snapshotId, args.op);
        break;
      default:
        invalid('Unsupported UIA operation.');
    }
    return { id: request.id, ok: true, value };
  } catch (error) {
    const code = record(error) && typeof error.code === 'string' ? error.code : 'UIA_OPERATION_FAILED';
    const message = error instanceof Error ? error.message : 'The native UIA operation failed.';
    return { id: request.id, ok: false, error: { code, message } };
  }
}

process.stdin.on('data', chunk => {
  if (ended) return;
  if (busy || buffer.length + chunk.length > settings.maxRequestBytes) {
    process.stderr.write('UIA helper received overlapping or oversized input.\n');
    process.exit(1);
  }
  buffer = Buffer.concat([buffer, chunk]);
  const end = buffer.indexOf(10);
  if (end < 0) return;
  if (end + 1 !== buffer.length) {
    process.stderr.write('UIA helper received multiple request frames.\n');
    process.exit(1);
  }
  let request;
  try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, end))); }
  catch { process.stderr.write('Invalid UIA helper JSON.\n'); process.exit(1); }
  buffer = Buffer.alloc(0);
  if (!record(request) || typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 128 || typeof request.operation !== 'string') {
    process.stderr.write('Invalid UIA helper request envelope.\n');
    process.exit(1);
  }
  busy = true;
  void dispatch(request).then(response => {
    let text = JSON.stringify(response) + '\n';
    if (Buffer.byteLength(text, 'utf8') > settings.maxResultBytes) {
      text = JSON.stringify({ id: request.id, ok: false, error: { code: 'UIA_RESULT_LIMIT', message: 'UIA response exceeded maxResultBytes.' } }) + '\n';
    }
    busy = false;
    process.stdout.write(text);
    if (ended) finish();
  }).catch(error => {
    process.stderr.write('UIA helper failed to deliver response: ' + String(error) + '\n');
    process.exit(1);
  });
});
process.stdin.on('end', () => {
  ended = true;
  if (buffer.length !== 0) process.exitCode = 1;
  if (!busy) void ready.then(finish, () => { process.exitCode = 1; });
});
`
