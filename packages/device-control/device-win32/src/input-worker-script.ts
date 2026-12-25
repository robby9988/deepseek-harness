/** Private Node helper script for UIPI-gated Tier-2/Tier-3 input and capture-excluded HUD overlays. */
export const WIN32_INPUT_WORKER_SCRIPT = String.raw`
import { Worker } from 'node:worker_threads';

const settings = JSON.parse(process.argv[3]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let inputMod;
let overlayMod;
let overlaySession;
let startupError;
try {
  inputMod = await import(process.argv[1]);
  overlayMod = await import(process.argv[2]);
} catch (cause) {
  startupError = cause;
}
let buffer = Buffer.alloc(0);
let activeTier3 = undefined;

const TIER3_OPS = new Set(['pointer_click', 'pointer_drag', 'pointer_scroll', 'key_combo', 'type_text']);
const TIER3_WORKER_SOURCE = [
  "import { parentPort, workerData } from 'node:worker_threads';",
  "const run = async () => {",
  "  const mod = await import(workerData.moduleUrl);",
  "  const { operation, args, killSwitch } = workerData;",
  "  let value;",
  "  switch (operation) {",
  "    case 'pointer_click':",
  "      value = mod.pointerClick({ windowHandle: args.windowHandle, processId: args.processId, x: args.x, y: args.y, button: args.button, ...(args.clickCount === undefined ? {} : { clickCount: args.clickCount }), killSwitch });",
  "      break;",
  "    case 'pointer_drag':",
  "      value = mod.pointerDrag({ windowHandle: args.windowHandle, processId: args.processId, fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY, button: args.button, ...(args.steps === undefined ? {} : { steps: args.steps }), killSwitch });",
  "      break;",
  "    case 'pointer_scroll':",
  "      value = mod.pointerScroll({ windowHandle: args.windowHandle, processId: args.processId, x: args.x, y: args.y, direction: args.direction, amount: args.amount, killSwitch });",
  "      break;",
  "    case 'key_combo':",
  "      value = mod.keyCombo({ windowHandle: args.windowHandle, processId: args.processId, keys: args.keys, killSwitch });",
  "      break;",
  "    case 'type_text':",
  "      value = mod.typeText({ windowHandle: args.windowHandle, processId: args.processId, text: args.text, killSwitch });",
  "      break;",
  "    default:",
  "      parentPort.postMessage({ ok: false, code: 'INPUT_INVALID_ARGUMENT', message: 'Unsupported Tier-3 input operation.' });",
  "      return;",
  "  }",
  "  parentPort.postMessage({ ok: true, value });",
  "};",
  "run().catch(error => {",
  "  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'INPUT_OPERATION_FAILED';",
  "  const message = error instanceof Error && error.message.length <= 1024 ? error.message : 'The input operation failed.';",
  "  parentPort.postMessage({ ok: false, code, message });",
  "});",
].join('\n');

function ensureOverlay() {
  if (overlaySession !== undefined) return overlaySession;
  overlaySession = new overlayMod.OverlaySession('DSH Device Control');
  return overlaySession;
}

function closeOverlay() {
  if (overlaySession === undefined) return;
  const current = overlaySession;
  overlaySession = undefined;
  try { current.close(); } catch { /* Best-effort teardown on helper exit. */ }
}

function writeResponse(response) {
  let text = JSON.stringify(response) + '\n';
  if (Buffer.byteLength(text, 'utf8') > settings.maxResultBytes) {
    text = JSON.stringify({ id: response.id, ok: false, error: { code: 'INPUT_OPERATION_FAILED', message: 'Input response exceeded byte limit.' } }) + '\n';
  }
  process.stdout.write(text);
}

function hideOverlayIfShown(showOverlay) {
  if (showOverlay && overlaySession !== undefined) {
    try { overlaySession.hide(); } catch { /* Hide failure must not mask the input outcome. */ }
  }
}

function runTier3(request, args, killSwitch, showOverlay) {
  if (activeTier3 !== undefined) {
    hideOverlayIfShown(showOverlay);
    writeResponse({ id: request.id, ok: false, error: { code: 'INPUT_OPERATION_FAILED', message: 'Another Tier-3 input operation is already active.' } });
    return;
  }
  const worker = new Worker(
    new URL('data:text/javascript;base64,' + Buffer.from(TIER3_WORKER_SOURCE, 'utf8').toString('base64')),
    { workerData: { moduleUrl: process.argv[1], operation: request.operation, args, killSwitch } },
  );
  activeTier3 = worker;
  let settled = false;
  const finish = response => {
    if (settled) return;
    settled = true;
    if (activeTier3 === worker) activeTier3 = undefined;
    hideOverlayIfShown(showOverlay);
    writeResponse(response);
  };
  worker.once('message', msg => {
    if (msg && msg.ok) finish({ id: request.id, ok: true, value: msg.value });
    else finish({ id: request.id, ok: false, error: { code: msg?.code ?? 'INPUT_OPERATION_FAILED', message: msg?.message ?? 'The input operation failed.' } });
  });
  worker.once('error', error => {
    const message = error instanceof Error && error.message.length <= 1024 ? error.message : 'The input worker thread failed.';
    finish({ id: request.id, ok: false, error: { code: 'INPUT_WORKER_FAILED', message } });
  });
  worker.once('exit', code => {
    if (!settled) {
      finish({ id: request.id, ok: false, error: { code: 'INPUT_WORKER_FAILED', message: 'The input worker thread exited unexpectedly (' + code + ').' } });
    }
  });
}

function dispatch(request) {
  if (startupError !== undefined || inputMod === undefined || overlayMod === undefined) {
    writeResponse({ id: request.id, ok: false, error: { code: 'INPUT_UNAVAILABLE', message: 'The installed Windows input or overlay addon could not be loaded.' } });
    return;
  }
  if (!record(request.args)) {
    writeResponse({ id: request.id, ok: false, error: { code: 'INPUT_INVALID_ARGUMENT', message: 'Input arguments must be an object.' } });
    return;
  }
  const args = request.args;
  if (request.operation === 'interrupt_input') {
    try {
      inputMod.interruptInput();
      writeResponse({ id: request.id, ok: true, value: { interrupted: true } });
    } catch (error) {
      const code = record(error) && typeof error.code === 'string' ? error.code : 'INPUT_OPERATION_FAILED';
      const message = error instanceof Error && error.message.length <= 1024 ? error.message : 'Failed to interrupt input.';
      writeResponse({ id: request.id, ok: false, error: { code, message } });
    }
    return;
  }
  const killSwitch = {
    mouseDeadbandPx: settings.input.killSwitchMouseDeadbandPx,
    escWindowMs: settings.input.killSwitchEscWindowMs,
  };
  const showOverlay = args.overlay !== undefined;
  try {
    if (showOverlay && record(args.overlay)) {
      ensureOverlay().showTarget(args.overlay);
    }
    if (TIER3_OPS.has(request.operation)) {
      runTier3(request, args, killSwitch, showOverlay);
      return;
    }
    let value;
    try {
      switch (request.operation) {
        case 'query_integrity_level':
          value = { integrityLevel: inputMod.queryIntegrityLevel(args.processId) };
          break;
        case 'post_click':
          value = inputMod.postClick({
            windowHandle: args.windowHandle,
            processId: args.processId,
            x: args.x,
            y: args.y,
            button: args.button,
            ...(settings.input.allowedPostClickClasses.length === 0 ? {} : { allowedWindowClasses: settings.input.allowedPostClickClasses }),
          });
          break;
        case 'overlay_supported':
          value = { supported: Boolean(overlayMod.overlaySupported()) };
          break;
        case 'overlay_hide':
          if (overlaySession !== undefined) overlaySession.hide();
          value = { hidden: true };
          break;
        default:
          writeResponse({ id: request.id, ok: false, error: { code: 'INPUT_INVALID_ARGUMENT', message: 'Unsupported input operation.' } });
          return;
      }
      writeResponse({ id: request.id, ok: true, value });
    } finally {
      hideOverlayIfShown(showOverlay);
    }
  } catch (error) {
    hideOverlayIfShown(showOverlay);
    const code = record(error) && typeof error.code === 'string' ? error.code : 'INPUT_OPERATION_FAILED';
    const message = error instanceof Error && error.message.length <= 1024 ? error.message : 'The input operation failed.';
    writeResponse({ id: request.id, ok: false, error: { code, message } });
  }
}

process.stdin.on('data', chunk => {
  if (buffer.length + chunk.length > settings.maxRequestBytes) {
    process.stderr.write('Input helper exceeded request byte limit.\n');
    process.exit(1);
  }
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf(10);
    if (end < 0) return;
    const frame = buffer.subarray(0, end);
    buffer = buffer.subarray(end + 1);
    let request;
    try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame)); }
    catch { process.stderr.write('Invalid input helper JSON.\n'); process.exit(1); }
    if (!record(request) || typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 128 || typeof request.operation !== 'string') {
      process.stderr.write('Invalid input helper request envelope.\n');
      process.exit(1);
    }
    dispatch(request);
  }
});
process.stdin.on('end', () => {
  closeOverlay();
  if (buffer.length !== 0) process.exitCode = 1;
});
`
