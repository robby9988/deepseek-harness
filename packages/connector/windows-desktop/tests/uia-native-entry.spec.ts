/** Exercise the real public wrapper while replacing only the external native addon boundary. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UiaError, UiaSession, type UiaElementId, type UiaSessionOptions, type UiaSnapshotId, type UiaSnapshotOptions,
} from '../../../../native/system/packages/entry/src/uia.ts'

const boundary = vi.hoisted(() => ({
  createRequire: vi.fn(),
  require: vi.fn<(file: string) => unknown>(),
  resolve: vi.fn<(name: string) => string>(),
  construct: vi.fn<(id: string, options: UiaSessionOptions) => object>(),
}))

vi.mock('node:module', () => ({ createRequire: boundary.createRequire }))

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
const sessionSettings: UiaSessionOptions = { connectionTimeoutMs: 1_000, transactionTimeoutMs: 2_000, snapshotTtlMs: 30_000 }
const limits: UiaSnapshotOptions = {
  windowHandle: '0x123', maxNodes: 10, maxScanNodes: 100, maxDepth: 8, maxTextChars: 100, maxResultBytes: 8_192,
}
const snapshotId = 'owned.1' as UiaSnapshotId
const rootId = 'owned.1.1' as UiaElementId
const buttonId = 'owned.1.2' as UiaElementId

function nativeSnapshot() {
  return {
    snapshotId, windowHandle: '0x123', processId: 42, truncated: false, reasons: [] as string[],
    nodes: [
      {
        id: rootId, name: 'Win', automationId: '100', className: 'Win', controlType: 50032,
        enabled: true, offscreen: false, password: false,
        bounds: { left: -10, top: 0, width: 200, height: 100 }, patterns: [] as string[],
      },
      {
        id: buttonId, parentId: rootId, name: 'Run', automationId: '101', className: 'Btn', controlType: 50000,
        enabled: true, offscreen: false, password: false,
        bounds: { left: 1, top: 2, width: 40, height: 20 }, patterns: ['invoke', 'value'],
      },
    ],
  }
}

function nativeSession() {
  return {
    snapshot: vi.fn<(options: UiaSnapshotOptions) => unknown>(() => ({ value: nativeSnapshot() })),
    invoke: vi.fn<(snapshot: string, element: string) => unknown>(() => ({ completed: true })),
    setValue: vi.fn<(snapshot: string, element: string, value: string) => unknown>(() => ({ completed: true })),
    close: vi.fn<() => void>(),
  }
}

let native = nativeSession()

function platform(value: string, arch = 'x64'): void {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value })
  Object.defineProperty(process, 'arch', { ...originalArch, value: arch })
}

function errorFrom(action: () => unknown, code: UiaError['code']): UiaError {
  try { action() } catch (error) {
    expect(error).toBeInstanceOf(UiaError)
    expect((error as UiaError).code).toBe(code)
    return error as UiaError
  }
  throw new Error(`Expected ${code}.`)
}

beforeEach(() => {
  vi.resetAllMocks()
  platform('win32')
  native = nativeSession()
  boundary.createRequire.mockReturnValue(Object.assign(boundary.require, { resolve: boundary.resolve }))
  boundary.resolve.mockReturnValue('/fixture/node-addon-system-win32-x64/package.json')
  boundary.construct.mockReturnValue(native)
  boundary.require.mockReturnValue({
    UiaSession: function NativeSession(id: string, options: UiaSessionOptions) {
      return boundary.construct(id, options)
    },
  })
})

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  Object.defineProperty(process, 'arch', originalArch)
})

describe('native UIA public entry loading and ownership', () => {
  it('imports on an unsupported platform without resolving or loading a native addon', async () => {
    platform('linux')
    vi.resetModules()
    await import('../../../../native/system/packages/entry/src/uia.ts')
    expect(boundary.createRequire).not.toHaveBeenCalled()
    expect(boundary.require).not.toHaveBeenCalled()
  })

  it.each(['x64', 'arm64'])('loads only the declared Windows %s platform package', (arch) => {
    platform('win32', arch)
    boundary.resolve.mockReturnValue(`/fixture/node-addon-system-win32-${arch}/package.json`)
    const owner = new UiaSession('client', sessionSettings)
    expect(boundary.resolve).toHaveBeenCalledExactlyOnceWith(`@deepseek-ai/node-addon-system-win32-${arch}/package.json`)
    expect(boundary.require).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/[\\/]bin[\\/]uia\.node$/))
    owner.close()
    expect(native.close).toHaveBeenCalledOnce()
  })

  it.each([
    ['linux', 'x64'], ['darwin', 'arm64'], ['win32', 'ia32'], ['win32', 'riscv64'],
  ])('rejects %s/%s before native loading', (host, arch) => {
    platform(host, arch)
    errorFrom(() => new UiaSession('client', sessionSettings), 'UIA_UNSUPPORTED_PLATFORM')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it('uses independent native UUIDs even when labels are identical or contain accepted punctuation', () => {
    const secondNative = nativeSession()
    boundary.construct.mockReturnValueOnce(native).mockReturnValueOnce(secondNative)
    const first = new UiaSession('client._:-', sessionSettings)
    const second = new UiaSession('client._:-', sessionSettings)
    const ids = boundary.construct.mock.calls.map(([id]) => id)
    expect(ids).toHaveLength(2)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(ids[0]).not.toBe(ids[1])
    const firstCall = boundary.construct.mock.calls[0]
    if (firstCall === undefined) throw new Error('Expected the first native session construction.')
    expect(firstCall[1]).toEqual(sessionSettings)
    expect(firstCall[1]).not.toBe(sessionSettings)
    first.close()
    first.close()
    expect(native.close).toHaveBeenCalledOnce()
    expect(secondNative.close).not.toHaveBeenCalled()
    second.invoke(snapshotId, buttonId)
    expect(secondNative.invoke).toHaveBeenCalledExactlyOnceWith(snapshotId, buttonId)
    second.close()
  })

  it.each(['resolve', 'load', 'construct'] as const)('preserves a native %s failure as the unavailable cause', (stage) => {
    const cause = new Error('external native boundary failure')
    if (stage === 'resolve') boundary.resolve.mockImplementation(() => { throw cause })
    if (stage === 'load') boundary.require.mockImplementation(() => { throw cause })
    if (stage === 'construct') boundary.construct.mockImplementation(() => { throw cause })
    const error = errorFrom(() => new UiaSession('client', sessionSettings), 'UIA_UNAVAILABLE')
    expect(error.cause).toBe(cause)
    expect(native.close).not.toHaveBeenCalled()
  })

  it.each([undefined, null, [], {}, { UiaSession: 42 }])('rejects malformed native module %j', (binding) => {
    boundary.require.mockReturnValue(binding)
    const error = errorFrom(() => new UiaSession('client', sessionSettings), 'UIA_UNAVAILABLE')
    expect(error.cause).toMatchObject({ code: 'UIA_PROTOCOL_ERROR' })
  })

  it('closes an initialized native owner when its public interface is incompatible', () => {
    boundary.construct.mockReturnValue({ ...native, invoke: undefined })
    errorFrom(() => new UiaSession('client', sessionSettings), 'UIA_UNAVAILABLE')
    expect(native.close).toHaveBeenCalledOnce()
  })

  it('contains shutdown failure while rejecting an incompatible native owner', () => {
    const cleanup = new Error('native shutdown failed')
    native.close.mockImplementation(() => { throw cleanup })
    boundary.construct.mockReturnValue({ ...native, snapshot: undefined })
    const unavailable = errorFrom(() => new UiaSession('client', sessionSettings), 'UIA_UNAVAILABLE')
    expect(unavailable.cause).toBeInstanceOf(AggregateError)
    expect((unavailable.cause as AggregateError).errors).toEqual([
      expect.objectContaining({ code: 'UIA_PROTOCOL_ERROR' }), cleanup,
    ])
    expect(native.close).toHaveBeenCalledOnce()
  })

  it('marks the instance closed before a failed native close and never joins it twice', () => {
    const cause = new Error('native shutdown failed')
    const owner = new UiaSession('client', sessionSettings)
    native.close.mockImplementation(() => { throw cause })
    const failedClose = errorFrom(() => { owner.close() }, 'UIA_WORKER_FAILED')
    expect(failedClose.cause).toBe(cause)
    expect(errorFrom(() => { owner.close() }, 'UIA_WORKER_FAILED')).toBe(failedClose)
    expect(native.close).toHaveBeenCalledOnce()
    errorFrom(() => owner.snapshot(limits), 'UIA_DISPOSED')
    errorFrom(() => owner.invoke(snapshotId, buttonId), 'UIA_DISPOSED')
    errorFrom(() => owner.setValue(snapshotId, buttonId, 'new'), 'UIA_DISPOSED')
    expect(native.snapshot).not.toHaveBeenCalled()
    expect(native.invoke).not.toHaveBeenCalled()
    expect(native.setValue).not.toHaveBeenCalled()
  })
})

describe('native UIA public input guards', () => {
  it.each([undefined, null, 1, '', 'x'.repeat(65), 'with space', '用户', 'bad/label'])('rejects invalid caller label %j', (label) => {
    errorFrom(() => Reflect.construct(UiaSession, [label, sessionSettings]), 'UIA_INVALID_ARGUMENT')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  it.each([undefined, null, true, []])('rejects invalid session settings object %j', (settings) => {
    errorFrom(() => Reflect.construct(UiaSession, ['client', settings]), 'UIA_INVALID_ARGUMENT')
    expect(boundary.createRequire).not.toHaveBeenCalled()
  })

  for (const [key, maximum] of [
    ['connectionTimeoutMs', 60_000], ['transactionTimeoutMs', 60_000], ['snapshotTtlMs', 600_000],
  ] as const) {
    it.each([undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', maximum + 1])(`rejects invalid ${key} %j`, (value) => {
      errorFrom(() => Reflect.construct(UiaSession, ['client', { ...sessionSettings, [key]: value }]), 'UIA_INVALID_ARGUMENT')
      expect(boundary.createRequire).not.toHaveBeenCalled()
    })
  }

  it.each([
    { connectionTimeoutMs: 1, transactionTimeoutMs: 1, snapshotTtlMs: 1 },
    { connectionTimeoutMs: 60_000, transactionTimeoutMs: 60_000, snapshotTtlMs: 600_000 },
  ])('accepts documented session boundary %j', (settings) => {
    new UiaSession('x'.repeat(64), settings).close()
  })

  it.each([undefined, null, true, []])('rejects invalid snapshot settings object %j', (settings) => {
    const owner = new UiaSession('client', sessionSettings)
    errorFrom(() => Reflect.apply(owner.snapshot.bind(owner), undefined, [settings]), 'UIA_INVALID_ARGUMENT')
    expect(native.snapshot).not.toHaveBeenCalled()
    owner.close()
  })

  it.each(['0', '0x0', '0X12', '-1', ' 1', '1.5', '0xZZ', '18446744073709551616', '0x10000000000000000', 123, null])('rejects HWND %j', (windowHandle) => {
    const owner = new UiaSession('client', sessionSettings)
    errorFrom(() => Reflect.apply(owner.snapshot.bind(owner), undefined, [{ ...limits, windowHandle }]), 'UIA_INVALID_ARGUMENT')
    expect(native.snapshot).not.toHaveBeenCalled()
    owner.close()
  })

  it.each([undefined, '1', '0x1', '0xFFFFFFFFFFFFFFFF', '18446744073709551615'])('accepts the optional or bounded HWND %j', (windowHandle) => {
    const owner = new UiaSession('client', sessionSettings)
    const input = { ...limits }
    if (windowHandle === undefined) delete input.windowHandle
    else input.windowHandle = windowHandle
    owner.snapshot(input)
    expect(native.snapshot).toHaveBeenCalledExactlyOnceWith(input)
    const call = native.snapshot.mock.calls[0]
    if (call === undefined) throw new Error('Expected a native snapshot request.')
    expect(call[0]).not.toBe(input)
    owner.close()
  })

  it.each([
    ['maxNodes', 0], ['maxNodes', 10_001], ['maxScanNodes', 0], ['maxScanNodes', 100_001], ['maxScanNodes', 9],
    ['maxDepth', 0], ['maxDepth', 65], ['maxTextChars', 0], ['maxTextChars', 1_000_001],
    ['maxResultBytes', 255], ['maxResultBytes', 16_777_217], ['maxNodes', 1.5], ['maxNodes', '2'], ['maxNodes', Number.NaN],
  ])('rejects traversal %s=%j before native calls', (key, value) => {
    const owner = new UiaSession('client', sessionSettings)
    errorFrom(() => Reflect.apply(owner.snapshot.bind(owner), undefined, [{ ...limits, [key]: value }]), 'UIA_INVALID_ARGUMENT')
    expect(native.snapshot).not.toHaveBeenCalled()
    owner.close()
  })

  it.each([
    { maxNodes: 1, maxScanNodes: 1, maxDepth: 1, maxTextChars: 1, maxResultBytes: 256 },
    { maxNodes: 10_000, maxScanNodes: 100_000, maxDepth: 64, maxTextChars: 1_000_000, maxResultBytes: 16_777_216 },
  ])('accepts documented traversal boundary %j', (input) => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: { ...nativeSnapshot(), nodes: [], truncated: true, reasons: ['max_result_bytes'] } })
    owner.snapshot(input)
    expect(native.snapshot).toHaveBeenCalledExactlyOnceWith(input)
    owner.close()
  })

  it.each([undefined, null, '', 'x'.repeat(257), 'bad token', '控件', 'bad/id'])('rejects malformed retained identity %j', (id) => {
    const owner = new UiaSession('client', sessionSettings)
    errorFrom(() => Reflect.apply(owner.invoke.bind(owner), undefined, [id, buttonId]), 'UIA_INVALID_ARGUMENT')
    errorFrom(() => Reflect.apply(owner.invoke.bind(owner), undefined, [snapshotId, id]), 'UIA_INVALID_ARGUMENT')
    expect(native.invoke).not.toHaveBeenCalled()
    owner.close()
  })

  it.each([
    { label: 'undefined', value: undefined }, { label: 'null', value: null }, { label: 'boolean', value: false },
    { label: 'number', value: 5 }, { label: 'object', value: {} }, { label: 'array', value: [] },
    { label: 'NUL-containing', value: 'a\0b' }, { label: 'oversized', value: 'a'.repeat(1_000_001) },
  ])('rejects $label Value input', ({ value }) => {
    const owner = new UiaSession('client', sessionSettings)
    errorFrom(() => Reflect.apply(owner.setValue.bind(owner), undefined, [snapshotId, buttonId, value]), 'UIA_INVALID_ARGUMENT')
    expect(native.setValue).not.toHaveBeenCalled()
    expect(native.invoke).not.toHaveBeenCalled()
    owner.close()
  })

  it('keeps an empty value distinct from Invoke and allows Unicode text', () => {
    const owner = new UiaSession('client', sessionSettings)
    expect(owner.setValue(snapshotId, buttonId, '')).toEqual({ completed: true })
    expect(owner.setValue(snapshotId, buttonId, '已审核 😀')).toEqual({ completed: true })
    expect(native.setValue.mock.calls).toEqual([[snapshotId, buttonId, ''], [snapshotId, buttonId, '已审核 😀']])
    expect(native.invoke).not.toHaveBeenCalled()
    owner.close()
  })
})

describe('native UIA snapshot protocol boundary', () => {
  it('accepts omitted Option fields and returns only the documented DTO', () => {
    const value = nativeSnapshot()
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: { ...value, extra: 'not part of the API' } })
    const snapshot = owner.snapshot(limits)
    expect(snapshot).toEqual(value)
    const root = snapshot.nodes[0]
    if (root === undefined) throw new Error('Expected the fixture window root.')
    expect(Object.hasOwn(root, 'parentId')).toBe(false)
    expect(Object.hasOwn(snapshot, 'extra')).toBe(false)
    expect(snapshot).not.toBe(value)
    expect(snapshot.nodes).not.toBe(value.nodes)
    owner.close()
  })

  it('accepts an empty byte-truncated snapshot and all declared reasons', () => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: {
      ...nativeSnapshot(), nodes: [], truncated: true,
      reasons: ['max_nodes', 'max_scan_nodes', 'max_depth', 'max_text_chars', 'max_result_bytes'],
    } })
    expect(owner.snapshot(limits).nodes).toEqual([])
    owner.close()
  })

  it.each([undefined, null, [], true, {}, { value: null }, { value: nativeSnapshot(), error: null }])('rejects invalid snapshot envelope %j', (reply) => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue(reply)
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  it('rejects simultaneous successful value and structured failure', () => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: nativeSnapshot(), error: { code: 'UIA_TIMEOUT', message: 'timeout' } })
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  const malformedSnapshots: [string, (value: ReturnType<typeof nativeSnapshot>) => unknown][] = [
    ['invalid snapshot identity', value => ({ ...value, snapshotId: 'bad/id' })],
    ['zero HWND', value => ({ ...value, windowHandle: '0x0' })],
    ['zero process', value => ({ ...value, processId: 0 })],
    ['out of range process', value => ({ ...value, processId: 0x1_0000_0000 })],
    ['missing nodes', value => ({ ...value, nodes: undefined })],
    ['too many nodes', value => ({ ...value, nodes: Array.from({ length: 11 }, () => value.nodes[0]) })],
    ['nonboolean truncation', value => ({ ...value, truncated: 0 })],
    ['missing reasons', value => ({ ...value, reasons: null })],
    ['unknown reason', value => ({ ...value, truncated: true, reasons: ['unknown'] })],
    ['duplicate reasons', value => ({ ...value, truncated: true, reasons: ['max_nodes', 'max_nodes'] })],
    ['truncation without reason', value => ({ ...value, truncated: true })],
    ['reason without truncation', value => ({ ...value, reasons: ['max_nodes'] })],
  ]
  it.each(malformedSnapshots)('rejects %s', (_name, change) => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: change(nativeSnapshot()) })
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  const malformedNodes: [string, Record<string, unknown> | null][] = [
    ['nonobject node', null], ['invalid identity', { id: 'bad id' }], ['duplicate identity', { id: rootId }],
    ['missing parent', { parentId: undefined }], ['parent out of order', { parentId: 'future.node' }], ['nullable parent', { parentId: null }],
    ['missing name', { name: null }], ['too much name', { name: 'a'.repeat(101) }],
    ['invalid automation id', { automationId: 1 }], ['too much automation id', { automationId: 'a'.repeat(101) }],
    ['invalid class', { className: false }], ['too much class', { className: 'a'.repeat(101) }],
    ['negative control type', { controlType: -1 }], ['fractional control type', { controlType: 1.5 }],
    ['nonboolean enabled', { enabled: 1 }], ['nonboolean offscreen', { offscreen: null }],
    ['nonboolean password', { password: 'false' }],
    ['missing bounds', { bounds: null }], ['nonfinite bounds', { bounds: { left: Number.NaN, top: 0, width: 1, height: 1 } }],
    ['negative bounds', { bounds: { left: 0, top: 0, width: -1, height: 1 } }],
    ['string bounds', { bounds: { left: 0, top: 0, width: '1', height: 1 } }],
    ['missing patterns', { patterns: null }], ['unknown pattern', { patterns: ['click'] }],
    ['duplicate pattern', { patterns: ['invoke', 'invoke'] }], ['too many patterns', { patterns: ['invoke', 'value', 'invoke'] }],
  ]
  it.each(malformedNodes)('rejects node with %s', (_name, change) => {
    const value = nativeSnapshot()
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ value: {
      ...value, nodes: [value.nodes[0], change === null ? null : { ...value.nodes[1], ...change }],
    } })
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  it('rejects a parent on the root and verifies UTF-16 and final serialized byte limits', () => {
    const owner = new UiaSession('client', sessionSettings)
    const value = nativeSnapshot()
    native.snapshot.mockReturnValue({ value: { ...value, nodes: [{ ...value.nodes[0], parentId: rootId }] } })
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    native.snapshot.mockReturnValue({ value: { ...value, nodes: [{ ...value.nodes[0], name: '😀😀' }] } })
    errorFrom(() => owner.snapshot({ ...limits, maxTextChars: 3 }), 'UIA_PROTOCOL_ERROR')
    native.snapshot.mockReturnValue({ value })
    errorFrom(() => owner.snapshot({ ...limits, maxResultBytes: 256 }), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })
})

describe('native UIA structured failures and action protocol', () => {
  const nativeCodes = [
    'UIA_INVALID_ARGUMENT', 'UIA_UNAVAILABLE', 'UIA_DISPOSED', 'UIA_STALE_SNAPSHOT',
    'UIA_ELEMENT_UNAVAILABLE', 'UIA_NOT_ENABLED', 'UIA_READ_ONLY', 'UIA_PATTERN_UNSUPPORTED',
    'UIA_ACCESS_DENIED', 'UIA_TIMEOUT', 'UIA_RESULT_LIMIT', 'UIA_OPERATION_FAILED', 'UIA_WORKER_FAILED',
  ] as const
  it.each(nativeCodes)('preserves structured %s regardless of human message text', (code) => {
    const owner = new UiaSession('client', sessionSettings)
    const error = { code, message: 'UIA_STALE_SNAPSHOT: this text must not select the failure code.' }
    native.snapshot.mockReturnValue({ error })
    native.invoke.mockReturnValue({ completed: false, error })
    expect(errorFrom(() => owner.snapshot(limits), code).message).toBe(error.message)
    expect(errorFrom(() => owner.invoke(snapshotId, buttonId), code).message).toBe(error.message)
    owner.close()
  })

  it.each([
    { label: 'null', error: null }, { label: 'array', error: [] }, { label: 'string', error: 'UIA_TIMEOUT' },
    { label: 'empty object', error: {} }, { label: 'unknown code', error: { code: 'UNKNOWN', message: 'failure' } },
    { label: 'numeric message', error: { code: 'UIA_TIMEOUT', message: 3 } },
    { label: 'oversized message', error: { code: 'UIA_TIMEOUT', message: 'a'.repeat(32_769) } },
  ])('rejects malformed native error with $label', ({ error }) => {
    const owner = new UiaSession('client', sessionSettings)
    native.snapshot.mockReturnValue({ error })
    native.setValue.mockReturnValue({ completed: false, error })
    errorFrom(() => owner.snapshot(limits), 'UIA_PROTOCOL_ERROR')
    errorFrom(() => owner.setValue(snapshotId, buttonId, 'new'), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  it.each([undefined, null, [], true, {}, { completed: 'true' }, { completed: false }, { completed: true, error: { code: 'UIA_TIMEOUT', message: 'timeout' } }, { completed: true, error: null }])('rejects malformed action reply %j', (reply) => {
    const owner = new UiaSession('client', sessionSettings)
    native.invoke.mockReturnValue(reply)
    native.setValue.mockReturnValue(reply)
    errorFrom(() => owner.invoke(snapshotId, buttonId), 'UIA_PROTOCOL_ERROR')
    errorFrom(() => owner.setValue(snapshotId, buttonId, 'new'), 'UIA_PROTOCOL_ERROR')
    owner.close()
  })

  it.each(['snapshot', 'invoke', 'setValue'] as const)('wraps thrown native %s infrastructure failures without retrying', (operation) => {
    const owner = new UiaSession('client', sessionSettings)
    const cause = new Error('UIA_STALE_SNAPSHOT: an infrastructure exception is not a structured expected failure')
    native[operation].mockImplementation(() => { throw cause })
    const run = operation === 'snapshot' ? () => owner.snapshot(limits)
      : operation === 'invoke' ? () => owner.invoke(snapshotId, buttonId)
        : () => owner.setValue(snapshotId, buttonId, 'new')
    expect(errorFrom(run, 'UIA_WORKER_FAILED').cause).toBe(cause)
    expect(native[operation]).toHaveBeenCalledOnce()
    owner.close()
  })
})
