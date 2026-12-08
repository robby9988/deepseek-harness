/** Private Node helper for one explicitly selected window; image bytes never enter tool results. */

/** JSON metadata, including request id, error text, envelope and newline, is bounded separately from base64. */
const CAPTURE_METADATA_BYTES = 1_024

/**
 * Bound a complete capture response, including base64 expansion and its JSON envelope.
 * @param maxImageBytes - maximum encoded PNG byte length.
 * @returns maximum UTF-8 bytes including the terminating newline.
 */
export function captureFrameLimit(maxImageBytes: number): number {
  return 4 * Math.ceil(maxImageBytes / 3) + CAPTURE_METADATA_BYTES
}

/** Synchronous native capture in a dedicated, managed Node helper with bounded JSONL input and output. */
export const WINDOWS_CAPTURE_SCRIPT = String.raw`
const settings = JSON.parse(process.argv[2]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let native;
let startupFailure;
try { native = await import(process.argv[1]); }
catch (cause) { startupFailure = cause; }
let buffer = Buffer.alloc(0);

function invalid(message) {
  const error = new Error(message);
  error.code = 'CAPTURE_INVALID_ARGUMENT';
  throw error;
}

function failure(error) {
  const nativeCode = record(error) && typeof error.code === 'string' ? error.code : '';
  const message = error instanceof Error ? error.message : 'The window capture failed.';
  let code;
  switch (nativeCode) {
    case 'CAPTURE_INVALID_ARGUMENT': code = 'WINDOWS_DESKTOP_INVALID_ARGS'; break;
    case 'CAPTURE_WINDOW_UNAVAILABLE': code = 'WINDOWS_DESKTOP_NOT_RUNNING'; break;
    case 'CAPTURE_ACCESS_DENIED': code = 'WINDOWS_DESKTOP_ACCESS_DENIED'; break;
    case 'CAPTURE_TIMEOUT': code = 'WINDOWS_DESKTOP_TIMEOUT'; break;
    case 'CAPTURE_RESULT_LIMIT': code = 'WINDOWS_DESKTOP_OUTPUT_LIMIT'; break;
    case 'CAPTURE_PROTOCOL_ERROR': code = 'WINDOWS_DESKTOP_PROTOCOL_ERROR'; break;
    case 'CAPTURE_UNAVAILABLE':
    case 'CAPTURE_UNSUPPORTED_PLATFORM':
    case 'CAPTURE_WORKER_FAILED': code = 'WINDOWS_DESKTOP_UNAVAILABLE'; break;
    default: code = 'WINDOWS_DESKTOP_OPERATION_FAILED';
  }
  return { code, message };
}

function dispatch(request) {
  if (startupFailure !== undefined || native === undefined) {
    return { id: request.id, ok: false, error: {
      code: 'WINDOWS_DESKTOP_UNAVAILABLE', message: 'The installed window capture addon could not be loaded.',
    } };
  }
  try {
    if (!record(request.args)) invalid('Capture arguments must be an object.');
    if (request.operation === 'capture_capabilities') {
      if (!native.captureSupported()) return { id: request.id, ok: false, error: {
        code: 'WINDOWS_DESKTOP_UNAVAILABLE', message: 'Window capture is unavailable in this Windows session.',
      } };
      return { id: request.id, ok: true, value: { capture: true } };
    }
    if (request.operation !== 'capture_window') invalid('Unsupported capture operation.');
    const args = request.args;
    const limits = {};
    if (!record(args.limits)) invalid('Capture image limits must be an object.');
    for (const key of ['maxImageBytes', 'maxImagePixels', 'maxDimension']) {
      const value = args.limits[key];
      if (!Number.isSafeInteger(value) || value < 1 || value > settings.capture[key]) invalid('Invalid capture image limit.');
      limits[key] = value;
    }
    const result = native.captureWindow({
      windowHandle: args.windowHandle, processId: args.processId,
      ...(args.region === undefined ? {} : { region: args.region }),
      maxFramePixels: settings.capture.maxFramePixels, timeoutMs: settings.capture.timeoutMs,
      ...limits,
    });
    if (!(result.png instanceof Uint8Array) || result.png.byteLength > limits.maxImageBytes) {
      return { id: request.id, ok: false, error: {
        code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message: 'Captured PNG exceeded its byte limit.',
      } };
    }
    const value = {
      windowHandle: result.windowHandle, processId: result.processId,
      sourceWidth: result.sourceWidth, sourceHeight: result.sourceHeight,
      region: result.region, pngBase64: '',
    };
    const response = { id: request.id, ok: true, value };
    if (Buffer.byteLength(JSON.stringify(response) + '\n', 'utf8') > 1024) {
      return { id: request.id, ok: false, error: {
        code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR', message: 'Capture metadata exceeded its byte limit.',
      } };
    }
    value.pngBase64 = Buffer.from(result.png).toString('base64');
    return response;
  } catch (error) {
    const response = { id: request.id, ok: false, error: failure(error) };
    if (Buffer.byteLength(JSON.stringify(response) + '\n', 'utf8') > 1024) {
      response.error.message = 'The window capture failed; its diagnostic exceeded the metadata limit.';
    }
    return response;
  }
}

process.stdin.on('data', chunk => {
  if (buffer.length + chunk.length > settings.maxRequestBytes) {
    process.stderr.write('Capture input exceeded its byte limit.\n');
    process.exit(1);
  }
  buffer = Buffer.concat([buffer, chunk]);
  const end = buffer.indexOf(10);
  if (end < 0) return;
  if (end + 1 !== buffer.length) {
    process.stderr.write('Capture helper received multiple request frames.\n');
    process.exit(1);
  }
  let request;
  try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, end))); }
  catch (error) { process.stderr.write('Invalid capture request JSON.\n'); process.exit(1); }
  buffer = Buffer.alloc(0);
  if (!record(request) || typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 128
    || typeof request.operation !== 'string') {
    process.stderr.write('Invalid capture request envelope.\n');
    process.exit(1);
  }
  try {
    const response = dispatch(request);
    let text = JSON.stringify(response) + '\n';
    if (Buffer.byteLength(text, 'utf8') > settings.maxResultBytes) {
      text = JSON.stringify({ id: request.id, ok: false, error: {
        code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT', message: 'Capture response exceeded its complete frame limit.',
      } }) + '\n';
    }
    process.stdout.write(text);
  } catch (error) {
    process.stderr.write('Capture helper could not serialize its response.\n');
    process.exit(1);
  }
});
process.stdin.on('end', () => { if (buffer.length !== 0) process.exitCode = 1; });
`
