/** Actual capture helper processes with a substituted external native module. */
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { captureFrameLimit, WINDOWS_CAPTURE_SCRIPT } from '../src/capture-script.ts'
import { resolveDesktopConfig } from '../src/config.ts'

const NATIVE = `
export function captureSupported() { return true; }
export function captureWindow(options) {
  process.stderr.write(JSON.stringify(options));
  return {
    windowHandle: options.windowHandle, processId: options.processId, sourceWidth: 4, sourceHeight: 3,
    region: options.region ?? { left: 0, top: 0, width: 4, height: 3 }, png: new Uint8Array(1024),
  };
}
`
const ARGS = {
  windowHandle: '0x123', processId: 42, region: { left: 1, top: 1, width: 2, height: 2 },
  limits: { maxImageBytes: 1024, maxImagePixels: 4, maxDimension: 4 },
}
function frame(operation = 'capture_window', args: unknown = ARGS): string {
  return JSON.stringify({ id: 'capture-test', operation, args }) + '\n'
}
function run(input: string | Buffer, native = NATIVE, maxImageBytes = 1024) {
  const config = resolveDesktopConfig({ capture: { enabled: true, maxImageBytes } })
  const result = spawnSync(process.execPath, [
    '--input-type=module', '--eval', WINDOWS_CAPTURE_SCRIPT,
    `data:text/javascript;base64,${Buffer.from(native).toString('base64')}`,
    JSON.stringify({ ...config, maxResultBytes: captureFrameLimit(maxImageBytes) }),
  ], { input, encoding: 'utf8', timeout: 20_000, maxBuffer: 100_000, windowsHide: true })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result
}
function response(stdout: string): unknown {
  expect(stdout.trim().split('\n')).toHaveLength(1)
  return JSON.parse(stdout)
}

describe('capture helper protocol', () => {
  it('probes without acquiring a frame', () => {
    const result = run(frame('capture_capabilities', {}))
    expect(result.status).toBe(0)
    expect(response(result.stdout)).toEqual({ id: 'capture-test', ok: true, value: { capture: true } })
    expect(result.stderr).toBe('')
  })

  it('sends only the explicit target and narrowed budgets to native capture', () => {
    const result = run(frame())
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stderr)).toEqual({
      windowHandle: ARGS.windowHandle, processId: 42, region: ARGS.region,
      maxFramePixels: 16_777_216, timeoutMs: 3000, ...ARGS.limits,
    })
    expect(response(result.stdout)).toEqual({ id: 'capture-test', ok: true, value: {
      windowHandle: ARGS.windowHandle, processId: 42, sourceWidth: 4, sourceHeight: 3,
      region: ARGS.region, pngBase64: Buffer.alloc(1024).toString('base64'),
    } })
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(1024)
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(captureFrameLimit(1024))
  })

  it('refuses unsupported capture and native module load failure', () => {
    for (const native of [NATIVE.replace('return true;', 'return false;'), 'throw new Error("missing addon");']) {
      const result = run(frame('capture_capabilities', {}), native)
      expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_UNAVAILABLE' } })
      expect(result.stderr).toBe('')
    }
  })

  it.each([
    ['CAPTURE_INVALID_ARGUMENT', 'WINDOWS_DESKTOP_INVALID_ARGS'],
    ['CAPTURE_WINDOW_UNAVAILABLE', 'WINDOWS_DESKTOP_NOT_RUNNING'],
    ['CAPTURE_ACCESS_DENIED', 'WINDOWS_DESKTOP_ACCESS_DENIED'],
    ['CAPTURE_TIMEOUT', 'WINDOWS_DESKTOP_TIMEOUT'],
    ['CAPTURE_RESULT_LIMIT', 'WINDOWS_DESKTOP_OUTPUT_LIMIT'],
    ['CAPTURE_OPERATION_FAILED', 'WINDOWS_DESKTOP_OPERATION_FAILED'],
    ['CAPTURE_WORKER_FAILED', 'WINDOWS_DESKTOP_UNAVAILABLE'],
    ['CAPTURE_PROTOCOL_ERROR', 'WINDOWS_DESKTOP_PROTOCOL_ERROR'],
    ['CAPTURE_UNSUPPORTED_PLATFORM', 'WINDOWS_DESKTOP_UNAVAILABLE'],
  ])('maps native %s without a mutation outcome', (code, expected) => {
    const native = `export function captureWindow() { throw Object.assign(new Error('capture failure'), { code: '${code}' }); }`
    expect(response(run(frame(), native).stdout)).toEqual({
      id: 'capture-test', ok: false, error: { code: expected, message: 'capture failure' },
    })
  })

  it('rejects enlarged per-request budgets before invoking native code', () => {
    const result = run(frame('capture_window', { ...ARGS, limits: { ...ARGS.limits, maxImageBytes: 1025 } }))
    expect(response(result.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
    expect(result.stderr).toBe('')
  })

  it('bounds native PNG bytes before base64 allocation and bounds metadata independently', () => {
    const oversized = run(frame(), NATIVE.replace('new Uint8Array(1024)', 'new Uint8Array(1025)'))
    expect(response(oversized.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } })
    const metadata = run(frame(), NATIVE.replace('windowHandle: options.windowHandle', 'windowHandle: \'中\'.repeat(1024)'))
    expect(response(metadata.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' } })
    const diagnostic = run(frame(), 'export function captureWindow() { throw new Error(\'中\'.repeat(2000)); }')
    expect(Buffer.byteLength(diagnostic.stdout)).toBeLessThanOrEqual(1024)
    expect(response(diagnostic.stdout)).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' } })
  })

  it.each(['not-json\n', '\uFEFF' + frame(), Buffer.from([0xff, 10]), frame() + frame(), '{partial'])(
    'rejects corrupt, overlapping, or incomplete request frames', (input) => {
      const result = run(input)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
    },
  )
})
