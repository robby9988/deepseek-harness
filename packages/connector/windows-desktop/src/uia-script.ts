/** Private Node helper source; only validated JSON crosses its managed-process boundary. */
export const WINDOWS_UIA_SCRIPT = String.raw`
const settings = JSON.parse(process.argv[2]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let session;
let buffer = Buffer.alloc(0);
let busy = false;
let ended = false;
const ready = import(process.argv[1]).then(module => {
  session = new module.UiaSession('windows-desktop', {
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
// Hold startup failures until the first correlated request can receive them.
void ready.catch(error => { /* The correlated request reports this startup failure. */ });

function failure(error) {
  const code = record(error) && typeof error.code === 'string' ? error.code : '';
  const message = error instanceof Error ? error.message : 'The native UIA operation failed.';
  switch (code) {
    case 'UIA_INVALID_ARGUMENT': return { code: 'WINDOWS_DESKTOP_INVALID_ARGS', message };
    case 'UIA_STALE_SNAPSHOT':
    case 'UIA_ELEMENT_UNAVAILABLE': return { code: 'WINDOWS_DESKTOP_STALE_ELEMENT', message };
    case 'UIA_NOT_ENABLED':
    case 'UIA_READ_ONLY':
    case 'UIA_PATTERN_UNSUPPORTED': return { code: 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION', message };
    case 'UIA_ACCESS_DENIED': return { code: 'WINDOWS_DESKTOP_ACCESS_DENIED', message };
    case 'UIA_RESULT_LIMIT': return { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message };
    case 'UIA_TIMEOUT': return { code: 'WINDOWS_DESKTOP_TIMEOUT', message };
    case 'UIA_UNAVAILABLE':
    case 'UIA_UNSUPPORTED_PLATFORM':
    case 'UIA_DISPOSED':
    case 'UIA_WORKER_FAILED': return { code: 'WINDOWS_DESKTOP_UNAVAILABLE', message };
    case 'UIA_PROTOCOL_ERROR': return { code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR', message };
    default: return { code: 'WINDOWS_DESKTOP_OPERATION_FAILED', message };
  }
}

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
  let value;
  try {
    await ready;
    if (!record(request.args)) invalid('UIA arguments must be an object.');
    const args = request.args;
    switch (request.operation) {
      case 'uia_capabilities': value = { uia: true }; break;
      case 'uia_snapshot':
        if (args.windowHandle !== undefined && typeof args.windowHandle !== 'string') invalid('Invalid window handle.');
        value = session.snapshot({
          ...(args.windowHandle === undefined ? {} : { windowHandle: args.windowHandle }),
          maxNodes: settings.uia.maxNodes, maxScanNodes: settings.uia.maxScanNodes,
          maxDepth: settings.uia.maxDepth, maxTextChars: settings.maxTextChars,
          maxResultBytes: settings.maxResultBytes - 512,
        });
        break;
      case 'uia_invoke':
      case 'uia_set_value':
        if (!settings.enableMutations) invalid('UIA mutations are disabled.');
        if (typeof args.snapshotId !== 'string' || typeof args.elementId !== 'string') invalid('Invalid UIA identities.');
        if (request.operation === 'uia_set_value') {
          if (typeof args.value !== 'string' || args.value.length > settings.maxTextChars || args.value.includes('\0')) {
            invalid('Invalid UIA value.');
          }
          value = session.setValue(args.snapshotId, args.elementId, args.value);
        } else value = session.invoke(args.snapshotId, args.elementId);
        break;
      default: invalid('Unsupported UIA operation.');
    }
    return { id: request.id, ok: true, value };
  } catch (error) {
    return { id: request.id, ok: false, error: failure(error) };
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
  catch (error) { process.stderr.write('Invalid UIA helper JSON.\n'); process.exit(1); }
  buffer = Buffer.alloc(0);
  if (!record(request) || typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 128 || typeof request.operation !== 'string') {
    process.stderr.write('Invalid UIA helper request envelope.\n');
    process.exit(1);
  }
  busy = true;
  void dispatch(request).then(response => {
    let text = JSON.stringify(response) + '\n';
    if (Buffer.byteLength(text, 'utf8') > settings.maxResultBytes) {
      text = JSON.stringify({ id: request.id, ok: false, error: {
        code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message: 'UIA response exceeded maxResultBytes.',
      } }) + '\n';
    }
    busy = false;
    process.stdout.write(text);
    if (ended) finish();
  }).catch(error => {
    process.stderr.write('UIA helper could not serialize or deliver its response: ' + String(error) + '\n');
    process.exit(1);
  });
});
process.stdin.on('end', () => {
  ended = true;
  if (buffer.length !== 0) process.exitCode = 1;
  if (!busy) void ready.then(finish, () => { process.exitCode = 1; });
});
`
