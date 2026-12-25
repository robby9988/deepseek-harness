/** Private Node helper script for WGC single-window capture, burst fusion, and local CPU OCR. */

const CAPTURE_METADATA_BYTES = 1_024

/**
 * Bound one complete capture or burst JSONL response frame including base64 expansion.
 * @param maxImageBytes - maximum encoded PNG bytes.
 * @returns maximum UTF-8 bytes including the trailing newline.
 */
export function captureFrameLimit(maxImageBytes: number): number {
  return 4 * Math.ceil(maxImageBytes / 3) + CAPTURE_METADATA_BYTES
}

/** Isolated helper script importing `@deepseek-ai/node-addon-system/capture` (argv[1]) and `/ocr` (argv[2]). */
export const WIN32_CAPTURE_WORKER_SCRIPT = String.raw`
const settings = JSON.parse(process.argv[3]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
let captureMod;
let ocrMod;
let startupError;
try {
  captureMod = await import(process.argv[1]);
  ocrMod = await import(process.argv[2]);
} catch (cause) {
  startupError = cause;
}
let buffer = Buffer.alloc(0);

function failure(code, message) {
  return { code, message };
}

function dispatch(request) {
  if (startupError !== undefined || captureMod === undefined || ocrMod === undefined) {
    return { id: request.id, ok: false, error: failure('CAPTURE_UNAVAILABLE', 'The installed Windows capture or OCR addon could not be loaded.') };
  }
  try {
    if (!record(request.args)) return { id: request.id, ok: false, error: failure('CAPTURE_INVALID_ARGUMENT', 'Capture arguments must be an object.') };
    const args = request.args;
    switch (request.operation) {
      case 'capture_capabilities':
        return { id: request.id, ok: true, value: { capture: Boolean(captureMod.captureSupported()) } };
      case 'ocr_capabilities':
        return { id: request.id, ok: true, value: { ocr: Boolean(ocrMod.ocrSupported()) } };
      case 'capture_window': {
        const result = captureMod.captureWindow({
          windowHandle: args.windowHandle,
          processId: args.processId,
          ...(args.region === undefined ? {} : { region: args.region }),
          maxFramePixels: settings.capture.maxFramePixels,
          maxImagePixels: settings.capture.maxImagePixels,
          maxDimension: settings.capture.maxDimension,
          maxImageBytes: settings.capture.maxImageBytes,
          timeoutMs: settings.capture.timeoutMs,
          ...(args.maskRects === undefined ? {} : { maskRects: args.maskRects }),
          ...(args.somBadges === undefined ? {} : { somBadges: args.somBadges }),
          ...(args.somTheme === undefined ? {} : { somTheme: args.somTheme }),
          ...(args.somMaxBadges === undefined ? {} : { somMaxBadges: args.somMaxBadges }),
        });
        const value = {
          windowHandle: result.windowHandle,
          processId: result.processId,
          sourceWidth: result.sourceWidth,
          sourceHeight: result.sourceHeight,
          region: result.region,
          pngBase64: Buffer.from(result.png).toString('base64'),
        };
        return { id: request.id, ok: true, value };
      }
      case 'capture_burst': {
        const result = captureMod.captureBurst({
          windowHandle: args.windowHandle,
          processId: args.processId,
          maxObserveMs: args.maxObserveMs,
          quietMs: args.quietMs,
          maxFramePixels: settings.capture.maxFramePixels,
          maxImagePixels: settings.capture.maxImagePixels,
          maxDimension: settings.capture.maxDimension,
          maxImageBytes: settings.capture.maxImageBytes,
          ...(args.prevEndHash === undefined ? {} : { prevEndHash: args.prevEndHash }),
          ...(args.minKeyframeGapMs === undefined ? {} : { minKeyframeGapMs: args.minKeyframeGapMs }),
          ...(args.maxKeyframes === undefined ? {} : { maxKeyframes: args.maxKeyframes }),
          ...(args.minDirtyRatio === undefined ? {} : { minDirtyRatio: args.minDirtyRatio }),
          ...(args.maxAlignedHamming === undefined ? {} : { maxAlignedHamming: args.maxAlignedHamming }),
          ...(args.hasPreviousAnchor === undefined ? {} : { hasPreviousAnchor: args.hasPreviousAnchor }),
          ...(args.maskRects === undefined ? {} : { maskRects: args.maskRects }),
          ...(args.somBadges === undefined ? {} : { somBadges: args.somBadges }),
          ...(args.somTheme === undefined ? {} : { somTheme: args.somTheme }),
          ...(args.somMaxBadges === undefined ? {} : { somMaxBadges: args.somMaxBadges }),
        });
        const value = {
          windowHandle: result.windowHandle,
          processId: result.processId,
          sourceWidth: result.sourceWidth,
          sourceHeight: result.sourceHeight,
          layout: result.layout,
          seamContinuity: result.seamContinuity,
          dirtyPct: result.dirtyPct,
          dirtyBoxes: result.dirtyBoxes,
          keyframesCaptured: result.keyframesCaptured,
          keyframesDeduped: result.keyframesDeduped,
          quiet: result.quiet,
          observedMs: result.observedMs,
          endHash: result.endHash,
          anchorWidth: result.anchorWidth,
          anchorHeight: result.anchorHeight,
          ...(result.png === undefined ? {} : { pngBase64: Buffer.from(result.png).toString('base64') }),
        };
        return { id: request.id, ok: true, value };
      }
      case 'ocr_window': {
        const result = ocrMod.ocrWindow({
          windowHandle: args.windowHandle,
          processId: args.processId,
          ...(args.region === undefined ? {} : { region: args.region }),
          maxFramePixels: settings.capture.maxFramePixels,
          maxImagePixels: settings.capture.maxImagePixels,
          maxDimension: settings.capture.maxDimension,
          maxImageBytes: settings.capture.maxImageBytes,
          timeoutMs: settings.capture.timeoutMs,
        }, {
          ...(settings.ocr.language === '' ? {} : { language: settings.ocr.language }),
          maxWords: settings.ocr.maxWords,
          maxTextChars: settings.maxTextChars,
        });
        return { id: request.id, ok: true, value: result };
      }
      default:
        return { id: request.id, ok: false, error: failure('CAPTURE_INVALID_ARGUMENT', 'Unsupported capture operation.') };
    }
  } catch (error) {
    const code = record(error) && typeof error.code === 'string' ? error.code : 'CAPTURE_OPERATION_FAILED';
    const message = error instanceof Error && error.message.length <= 1024 ? error.message : 'The capture or OCR operation failed.';
    return { id: request.id, ok: false, error: failure(code, message) };
  }
}

process.stdin.on('data', chunk => {
  if (buffer.length + chunk.length > settings.maxRequestBytes) {
    process.stderr.write('Capture helper input exceeded its byte limit.\n');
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
  catch { process.stderr.write('Invalid capture helper JSON.\n'); process.exit(1); }
  buffer = Buffer.alloc(0);
  if (!record(request) || typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 128 || typeof request.operation !== 'string') {
    process.stderr.write('Invalid capture helper request envelope.\n');
    process.exit(1);
  }
  let text = JSON.stringify(dispatch(request)) + '\n';
  if (Buffer.byteLength(text, 'utf8') > settings.maxResultBytes) {
    text = JSON.stringify({ id: request.id, ok: false, error: failure('CAPTURE_RESULT_LIMIT', 'Capture response exceeded its frame limit.') }) + '\n';
  }
  process.stdout.write(text);
});
process.stdin.on('end', () => { if (buffer.length !== 0) process.exitCode = 1; });
`
