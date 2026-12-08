/** Exercise the public capture wrapper while replacing only the external addon boundary. */
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CaptureError, captureSupported, captureWindow, type WindowCaptureOptions,
} from '../../../../native/system/packages/entry/src/capture.ts'

const boundary = vi.hoisted(() => ({
  createRequire: vi.fn(),
  require: vi.fn<(file: string) => unknown>(),
  resolve: vi.fn<(name: string) => string>(),
}))

vi.mock('node:module', () => ({ createRequire: boundary.createRequire }))

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
const limits: WindowCaptureOptions = {
  windowHandle: '0x123', processId: 42, maxFramePixels: 1_000, maxImagePixels: 1_000,
  maxDimension: 100, maxImageBytes: 8_192, timeoutMs: 5_000,
}

/** Valid, small PNG data keeps header checks independent from the attachment decoder. */
function png(width = 16, height = 8): Buffer {
  const chunk = (name: string, payload: Buffer): Buffer => {
    const type = Buffer.from(name, 'ascii')
    const body = Buffer.concat([type, payload])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const frame = Buffer.alloc(payload.length + 12)
    frame.writeUInt32BE(payload.length)
    body.copy(frame, 4)
    frame.writeUInt32BE((crc ^ 0xffffffff) >>> 0, payload.length + 8)
    return frame
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk('IEND', Buffer.alloc(0)),
  ])
}

function nativeValue() {
  return {
    windowHandle: '0x123', processId: 42, sourceWidth: 16, sourceHeight: 8,
    region: { left: 0, top: 0, width: 16, height: 8 }, png: png(),
  }
}

function nativeModule() {
  return {
    captureSupported: vi.fn<() => unknown>(() => true),
    captureWindow: vi.fn<(options: WindowCaptureOptions) => unknown>(() => ({ value: nativeValue() })),
    UiaSession: vi.fn(() => { throw new Error('Capture must never create a UI Automation session.') }),
  }
}

let native = nativeModule()

function platform(value: string, arch = 'x64'): void {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value })
  Object.defineProperty(process, 'arch', { ...originalArch, value: arch })
}

function errorFrom(action: () => unknown, code: CaptureError['code']): CaptureError {
  try { action() } catch (error) {
    expect(error).toBeInstanceOf(CaptureError)
    expect((error as CaptureError).code).toBe(code)
    return error as CaptureError
  }
  throw new Error(`Expected ${code}.`)
}

beforeEach(() => {
  vi.resetAllMocks()
  platform('win32')
  native = nativeModule()
  boundary.createRequire.mockReturnValue(Object.assign(boundary.require, { resolve: boundary.resolve }))
  boundary.resolve.mockReturnValue('/fixture/node-addon-system-win32-x64/package.json')
  boundary.require.mockReturnValue(native)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  Object.defineProperty(process, 'arch', originalArch)
})

describe('native capture entry loading', () => {
  it('imports without native resolution or a UI Automation owner', async () => {
    platform('linux')
    vi.resetModules()
    await import('../../../../native/system/packages/entry/src/capture.ts')
    expect(boundary.createRequire).not.toHaveBeenCalled()
    expect(boundary.require).not.toHaveBeenCalled()
    expect(native.UiaSession).not.toHaveBeenCalled()
  })

  it.each(['x64', 'arm64'])('loads the existing Windows %s addon only when called', (arch) => {
    platform('win32', arch)
    boundary.resolve.mockReturnValue(`/fixture/node-addon-system-win32-${arch}/package.json`)
    expect(captureSupported()).toBe(true)
    expect(boundary.resolve).toHaveBeenCalledExactlyOnceWith(`@deepseek-ai/node-addon-system-win32-${arch}/package.json`)
    expect(boundary.require).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/[\\/]bin[\\/]uia\.node$/))
    expect(native.captureSupported).toHaveBeenCalledOnce()
    expect(native.captureWindow).not.toHaveBeenCalled()
    expect(native.UiaSession).not.toHaveBeenCalled()
  })

  it.each([
    ['linux', 'x64'], ['darwin', 'arm64'], ['win32', 'ia32'], ['win32', 'riscv64'],
  ])('reports %s/%s unsupported before native loading', (host, arch) => {
    platform(host, arch)
    expect(captureSupported()).toBe(false)
    errorFrom(() => captureWindow(limits), 'CAPTURE_UNSUPPORTED_PLATFORM')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it('preserves a false OS support result without attempting capture', () => {
    native.captureSupported.mockReturnValue(false)
    expect(captureSupported()).toBe(false)
    expect(native.captureWindow).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'load'] as const)('preserves a native %s failure as unavailable', (stage) => {
    const cause = new Error('External addon loading failed.')
    if (stage === 'resolve') boundary.resolve.mockImplementation(() => { throw cause })
    else boundary.require.mockImplementation(() => { throw cause })
    expect(errorFrom(captureSupported, 'CAPTURE_UNAVAILABLE').cause).toBe(cause)
    expect(errorFrom(() => captureWindow(limits), 'CAPTURE_UNAVAILABLE').cause).toBe(cause)
  })

  it.each([
    undefined, null, [], {}, { captureSupported: true, captureWindow() {} },
    { captureSupported() {}, captureWindow: null }, { UiaSession() {} },
  ])('rejects incompatible native exports %j', (binding) => {
    boundary.require.mockReturnValue(binding)
    errorFrom(captureSupported, 'CAPTURE_PROTOCOL_ERROR')
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })

  it.each([undefined, null, 0, 1, 'true', {}, { value: true }])('rejects nonboolean support %j', (value) => {
    native.captureSupported.mockReturnValue(value)
    errorFrom(captureSupported, 'CAPTURE_PROTOCOL_ERROR')
    expect(native.captureSupported).toHaveBeenCalledOnce()
  })

  it.each(['captureSupported', 'captureWindow'] as const)('contains thrown native %s failures without retrying', (method) => {
    const cause = new Error('CAPTURE_TIMEOUT: message text cannot select an error code.')
    native[method].mockImplementation(() => { throw cause })
    expect(errorFrom(() => method === 'captureSupported' ? captureSupported() : captureWindow(limits), 'CAPTURE_WORKER_FAILED').cause).toBe(cause)
    expect(native[method]).toHaveBeenCalledOnce()
    expect(native.UiaSession).not.toHaveBeenCalled()
  })
})

describe('native capture input validation', () => {
  it.each([undefined, null, true, [], 'window'])('rejects settings %j before loading', (options) => {
    errorFrom(() => Reflect.apply(captureWindow, undefined, [options]), 'CAPTURE_INVALID_ARGUMENT')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it.each([undefined, null, '', '0', '0x0', '0X12', '-1', ' 1', '1.5', '0xZZ', '18446744073709551616', '0x10000000000000000', 123])('requires explicit nonzero HWND %j', (windowHandle) => {
    errorFrom(() => Reflect.apply(captureWindow, undefined, [{ ...limits, windowHandle }]), 'CAPTURE_INVALID_ARGUMENT')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it.each(['1', '0x1', '0xFFFFFFFFFFFFFFFF', '18446744073709551615'])('preserves HWND string precision for %s', (windowHandle) => {
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), windowHandle } })
    expect(captureWindow({ ...limits, windowHandle }).windowHandle).toBe(windowHandle)
    expect(native.captureWindow.mock.calls[0]?.[0].windowHandle).toBe(windowHandle)
  })

  for (const [key, maximum] of [
    ['processId', 0xffffffff], ['maxFramePixels', 67_108_864], ['maxImagePixels', 67_108_864],
    ['maxDimension', 16_384], ['maxImageBytes', 16_777_216], ['timeoutMs', 300_000],
  ] as const) {
    it.each([undefined, null, false, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', maximum + 1])(`rejects ${key}=%j`, (value) => {
      errorFrom(() => Reflect.apply(captureWindow, undefined, [{ ...limits, [key]: value }]), 'CAPTURE_INVALID_ARGUMENT')
      expect(boundary.createRequire).not.toHaveBeenCalled()
    })

    it.each([1, maximum])(`accepts ${key} boundary %s for native validation`, (value) => {
      native.captureWindow.mockReturnValue({ error: { code: 'CAPTURE_RESULT_LIMIT', message: 'Fixture exceeds a requested image limit.' } })
      errorFrom(() => captureWindow({ ...limits, [key]: value }), 'CAPTURE_RESULT_LIMIT')
      expect(native.captureWindow).toHaveBeenCalledExactlyOnceWith({ ...limits, [key]: value })
    })
  }

  it.each([
    null, true, [], {}, { left: 0, top: 0, width: 1 },
    { left: -1, top: 0, width: 1, height: 1 }, { left: 0, top: -1, width: 1, height: 1 },
    { left: 0.5, top: 0, width: 1, height: 1 }, { left: 0, top: 0, width: 0, height: 1 },
    { left: 0, top: 0, width: 1, height: 0 }, { left: 0, top: 0, width: 1.5, height: 1 },
    { left: 0, top: 0, width: '1', height: 1 }, { left: 0, top: 0, width: 1, height: Number.NaN },
    ...['left', 'top', 'width', 'height'].map(key => ({ left: 0, top: 0, width: 1, height: 1, [key]: 0x80000000 })),
  ])('rejects malformed pixel region %j', (region) => {
    errorFrom(() => Reflect.apply(captureWindow, undefined, [{ ...limits, region }]), 'CAPTURE_INVALID_ARGUMENT')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it('detaches and whitelists input fields without changing the caller object', () => {
    const region = { left: 2, top: 3, width: 4, height: 2, extra: 'discard' }
    const input = { ...limits, region, extra: 'discard' }
    const result = { ...nativeValue(), region: { left: 2, top: 3, width: 4, height: 2 }, png: png(4, 2) }
    native.captureWindow.mockReturnValue({ value: result })
    expect(captureWindow(input).region).toEqual(result.region)
    const request = native.captureWindow.mock.calls[0]?.[0]
    expect(request).toEqual({ ...limits, region: result.region })
    expect(request).not.toBe(input)
    expect(request?.region).not.toBe(region)
    expect(native.captureSupported).not.toHaveBeenCalled()
    expect(native.UiaSession).not.toHaveBeenCalled()
  })

  it('keeps validation limits independent of arguments mutated by the native binding', () => {
    native.captureWindow.mockImplementation((options) => {
      options.processId = 100
      options.maxFramePixels = 1_000_000
      return { value: { ...nativeValue(), processId: 100, sourceWidth: 200 } }
    })
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
    expect(limits.processId).toBe(42)
    expect(limits.maxFramePixels).toBe(1_000)
  })
})

describe('native capture output validation', () => {
  it('returns only detached image fields with exact byte and pixel limits', () => {
    const value = nativeValue()
    native.captureWindow.mockReturnValue({ value: { ...value, extra: 'discard' } })
    const output = captureWindow({ ...limits, maxFramePixels: 128, maxImagePixels: 128, maxDimension: 16, maxImageBytes: value.png.length })
    expect(output).toEqual({ ...value, png: Uint8Array.from(value.png) })
    expect(output).not.toBe(value)
    expect(output.region).not.toBe(value.region)
    expect(output.png).not.toBe(value.png)
    value.png[0] = 0
    value.region.left = 10
    expect(output.png[0]).toBe(137)
    expect(output.region.left).toBe(0)
    expect(Object.hasOwn(output, 'extra')).toBe(false)
  })

  it('accepts equivalent native HWND spelling while retaining exact process identity', () => {
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), windowHandle: '291' } })
    expect(captureWindow(limits).windowHandle).toBe('291')
  })

  it('checks complete-frame budgets even when only a small region is returned', () => {
    const region = { left: 15, top: 7, width: 1, height: 1 }
    const value = { ...nativeValue(), region, png: png(1, 1) }
    native.captureWindow.mockReturnValue({ value })
    expect(captureWindow({ ...limits, region, maxFramePixels: 128, maxImagePixels: 1 }).region).toEqual(region)
    errorFrom(() => captureWindow({ ...limits, region, maxFramePixels: 127, maxImagePixels: 1 }), 'CAPTURE_PROTOCOL_ERROR')
    errorFrom(() => captureWindow({ ...limits, region, maxDimension: 15, maxImagePixels: 1 }), 'CAPTURE_PROTOCOL_ERROR')
  })

  it('does not require the complete frame to fit the independent image-pixel budget', () => {
    const region = { left: 2, top: 3, width: 4, height: 2 }
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), region, png: png(4, 2) } })
    expect(captureWindow({ ...limits, region, maxFramePixels: 128, maxImagePixels: 8 }).png).toEqual(Uint8Array.from(png(4, 2)))
    errorFrom(() => captureWindow({ ...limits, region, maxImagePixels: 7 }), 'CAPTURE_PROTOCOL_ERROR')
  })

  it.each([undefined, null, [], false, {}, { value: null }, { value: nativeValue(), error: null }])('rejects invalid native envelope %j', (response) => {
    native.captureWindow.mockReturnValue(response)
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })

  it('rejects an envelope carrying both success and failure', () => {
    native.captureWindow.mockReturnValue({ value: nativeValue(), error: { code: 'CAPTURE_TIMEOUT', message: 'Timed out.' } })
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })

  const invalidValues: [string, Record<string, unknown>][] = [
    ['missing HWND', { windowHandle: undefined }], ['another HWND', { windowHandle: '0x124' }],
    ['zero HWND', { windowHandle: '0' }], ['numeric HWND', { windowHandle: 291 }],
    ['another PID', { processId: 43 }], ['zero PID', { processId: 0 }], ['fractional PID', { processId: 42.5 }],
    ['zero source width', { sourceWidth: 0 }], ['zero source height', { sourceHeight: 0 }],
    ['fractional source', { sourceWidth: 1.5 }], ['infinite source', { sourceHeight: Number.POSITIVE_INFINITY }],
    ['source over dimension', { sourceWidth: 101 }], ['source over pixel limit', { sourceWidth: 100, sourceHeight: 100 }],
    ['missing region', { region: undefined }], ['array region', { region: [] }],
    ['region outside source', { region: { left: 1, top: 0, width: 16, height: 8 } }],
    ['region below source', { region: { left: 0, top: 1, width: 16, height: 8 } }],
    ['negative region', { region: { left: -1, top: 0, width: 16, height: 8 } }],
    ['smaller unrequested region', { region: { left: 0, top: 0, width: 8, height: 8 }, png: png(8, 8) }],
    ['missing PNG', { png: undefined }], ['string PNG', { png: png().toString('base64') }],
    ['untyped PNG array', { png: [...png()] }], ['non-Buffer PNG', { png: Uint8Array.from(png()) }],
    ['empty PNG', { png: Buffer.alloc(0) }], ['truncated IHDR', { png: png().subarray(0, 32) }],
  ]
  it.each(invalidValues)('rejects %s', (_label, change) => {
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), ...change } })
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })

  it.each([
    ['signature', 0, 0], ['IHDR size', 8, 12], ['first chunk type', 12, 0x49444154],
    ['image width', 16, 15], ['image height', 20, 7], ['zero image width', 16, 0],
    ['oversized image height', 20, 0xffffffff],
  ] as const)('rejects an invalid PNG %s', (_label, offset, replacement) => {
    const value = nativeValue()
    value.png.writeUInt32BE(replacement, offset)
    native.captureWindow.mockReturnValue({ value })
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })

  it('rejects a PNG one byte larger than its caller budget', () => {
    const value = nativeValue()
    native.captureWindow.mockReturnValue({ value })
    errorFrom(() => captureWindow({ ...limits, maxImageBytes: value.png.length - 1 }), 'CAPTURE_PROTOCOL_ERROR')
  })

  it('rejects silently shifted or resized requested pixels', () => {
    const region = { left: 1, top: 1, width: 4, height: 2 }
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), region: { ...region, left: 2 }, png: png(4, 2) } })
    errorFrom(() => captureWindow({ ...limits, region }), 'CAPTURE_PROTOCOL_ERROR')
    native.captureWindow.mockReturnValue({ value: { ...nativeValue(), region: { ...region, width: 2 }, png: png(2, 2) } })
    errorFrom(() => captureWindow({ ...limits, region }), 'CAPTURE_PROTOCOL_ERROR')
  })
})

describe('native capture structured failures', () => {
  it.each([
    'CAPTURE_INVALID_ARGUMENT', 'CAPTURE_UNAVAILABLE', 'CAPTURE_WINDOW_UNAVAILABLE', 'CAPTURE_ACCESS_DENIED',
    'CAPTURE_TIMEOUT', 'CAPTURE_RESULT_LIMIT', 'CAPTURE_OPERATION_FAILED', 'CAPTURE_WORKER_FAILED',
  ] as const)('preserves %s independently from message text', (code) => {
    const error = { code, message: 'CAPTURE_TIMEOUT: message text does not classify this failure.' }
    native.captureWindow.mockReturnValue({ error })
    expect(errorFrom(() => captureWindow(limits), code).message).toBe(error.message)
    expect(native.captureWindow).toHaveBeenCalledOnce()
  })

  it.each([
    null, [], 'CAPTURE_TIMEOUT', {}, { code: 'UNKNOWN', message: 'Failure.' },
    { code: 'CAPTURE_PROTOCOL_ERROR', message: 'Wrapper-only code.' },
    { code: 'CAPTURE_TIMEOUT', message: 3 }, { code: 'CAPTURE_TIMEOUT', message: 'a'.repeat(32_769) },
  ])('rejects malformed native failure %j', (error) => {
    native.captureWindow.mockReturnValue({ error })
    errorFrom(() => captureWindow(limits), 'CAPTURE_PROTOCOL_ERROR')
  })
})
