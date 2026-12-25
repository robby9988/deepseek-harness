import { describe, expect, it } from 'vitest'
import {
  DeviceId,
  extractSensitiveMaskRects,
  resolveDeviceControlConfig,
  SnapshotId,
  TargetId,
  type DeviceTarget,
} from '@deepseek-ai/dsh-device-control'
import type { UiaElementId, UiaSnapshot, UiaSnapshotId } from '@deepseek-ai/node-addon-system/uia'
import {
  buildSomBadges,
  computeNormBox,
  computeSnapshotHash,
  isValidPngHeader,
  mapMaskRectsToNative,
  mapNativeError,
  mapNormPointToPhysical,
  mapOcrWordsToNodes,
  mapTargetRecord,
  mapUiaBounds,
  mapUiaControlType,
  mapUiaSnapshot,
  mapUiaState,
  parseOcrResult,
  parseUiaSnapshot,
  WIN32_DEVICE_ID,
} from '../src/mapping.ts'

const TARGET: DeviceTarget = {
  deviceId: WIN32_DEVICE_ID,
  targetId: TargetId('101'),
  kind: 'windows-desktop',
  title: 'Notepad',
  appIdentifier: 'notepad.exe',
  displayAppName: 'notepad',
  bounds: { x: 100, y: 200, width: 1000, height: 500 },
  dpiScale: 1.25,
  foreground: true,
  win32: { windowHandle: '101', processId: 42, windowClass: 'Notepad', integrityLevel: 'medium' },
}

function makePng(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('device-win32 mapping helpers', () => {
  it('maps UIA control types, bounds, norm boxes, norm points, and password state', () => {
    expect(mapUiaControlType(50000)).toBe('button')
    expect(mapUiaControlType(50004)).toBe('input')
    expect(mapUiaControlType(50032)).toBe('window')
    expect(mapUiaControlType(59999)).toBe('custom')
    expect(mapUiaBounds({ left: 10, top: 20, width: 30, height: 40 })).toEqual({ x: 10, y: 20, width: 30, height: 40 })
    expect(computeNormBox({ x: 600, y: 450, width: 200, height: 100 }, TARGET.bounds)).toEqual([500, 500, 200, 200])
    expect(computeNormBox({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 0, height: 0 })).toEqual([0, 0, 0, 0])
    expect(mapNormPointToPhysical([500, 500], TARGET.bounds)).toEqual({ x: 500, y: 250 })
    expect(mapNormPointToPhysical([1000, 1000], TARGET.bounds)).toEqual({ x: 999, y: 499 })
    expect(mapUiaState('toggle=on', false)).toBe('toggle=on')
    expect(mapUiaState('secret-token', true)).toBe('')
    expect(mapUiaState(undefined, false)).toBe('')
  })

  it('maps UIA snapshots with short numeric IDs, password redaction, and OCR fallback nodes', () => {
    const raw: UiaSnapshot = {
      snapshotId: 'snap-1' as UiaSnapshotId,
      windowHandle: '101',
      processId: 42,
      truncated: false,
      reasons: [],
      windowBounds: { left: 100, top: 200, width: 1000, height: 500 },
      sensitiveRects: [{ left: 10, top: 20, width: 50, height: 30 }],
      nodes: [
        {
          id: 'el-root' as UiaElementId, name: 'Main', automationId: '', className: 'Window',
          controlType: 50032, enabled: true, offscreen: false, password: false,
          bounds: { left: 100, top: 200, width: 1000, height: 500 }, patterns: ['window'],
        },
        {
          id: 'el-pwd' as UiaElementId, parentId: 'el-root' as UiaElementId, name: 'Password', automationId: 'pwd', className: 'Edit',
          controlType: 50004, enabled: true, offscreen: false, password: true,
          bounds: { left: 200, top: 250, width: 100, height: 30 }, patterns: ['value'], state: 'secret',
        },
      ],
    }
    const ocrNodes = mapOcrWordsToNodes({
      windowHandle: '101', processId: 42, sourceWidth: 1000, sourceHeight: 500,
      region: { left: 0, top: 0, width: 1000, height: 500 },
      language: 'en-US', text: 'OK', truncated: false,
      words: [{ text: 'OK', left: 10, top: 10, width: 30, height: 20 }],
    }, TARGET.bounds, 3)
    const mapped = mapUiaSnapshot(raw, TARGET, 'initial', 1234, ocrNodes)
    expect(mapped.snapshot.nodes).toHaveLength(3)
    expect(mapped.snapshot.nodes[0]?.shortId).toBe('1')
    expect(mapped.snapshot.nodes[1]).toMatchObject({ shortId: '2', parentShortId: '1', name: '', state: '', password: true, sensitive: true })
    expect(mapped.snapshot.nodes[2]).toMatchObject({ shortId: '3', source: 'ocr', name: 'OK', role: 'text' })
    expect(mapped.elementIds.get('2')).toBe('el-pwd')
    expect(mapped.sensitiveRects).toHaveLength(1)
    expect(computeSnapshotHash(mapped.snapshot)).toMatch(/^[0-9a-f]{64}$/)
    expect(computeSnapshotHash({
      ...mapped.snapshot,
      nodes: [{ ...mapped.snapshot.nodes[0]!, enabled: false }],
    })).toMatch(/^[0-9a-f]{64}$/)

    const { windowBounds: _wb, sensitiveRects: _sr, ...rawWithoutBounds } = raw
    const withoutWindowBounds = mapUiaSnapshot(rawWithoutBounds, TARGET, 'aligned', 2)
    expect(withoutWindowBounds.sensitiveRects).toEqual([])
  })

  it('clamps mask rects relative to window origin, handles negative monitor origins, caps at 256, and builds filtered SoM badges', () => {
    const offsetBounds = { x: 400, y: 300, width: 1000, height: 500 }
    const offsetTarget: DeviceTarget = { ...TARGET, bounds: offsetBounds }
    const extractedOffset = extractSensitiveMaskRects({
      snapshotId: SnapshotId('snap-offset'),
      target: offsetTarget,
      capturedAtMs: 1,
      seamContinuity: 'initial',
      truncated: false,
      nodes: [{
        shortId: '1', role: 'input', name: '', automationId: 'pwd',
        enabled: true, offscreen: false, password: true, sensitive: true,
        normBox: [100, 100, 200, 60],
        physicalBox: { x: 500, y: 350, width: 200, height: 30 },
        patterns: ['value'], state: '', source: 'uia',
      }],
    }, resolveDeviceControlConfig({ privacy: { maskPaddingPx: 4 } }))
    expect(extractedOffset).toEqual([{ x: 496, y: 346, width: 208, height: 38 }])
    expect(mapMaskRectsToNative(extractedOffset, offsetBounds)).toEqual([{ left: 96, top: 46, width: 208, height: 38 }])

    const negBounds = { x: -800, y: 100, width: 1000, height: 600 }
    const negTarget: DeviceTarget = { ...TARGET, bounds: negBounds }
    const extractedNeg = extractSensitiveMaskRects({
      snapshotId: SnapshotId('snap-neg'),
      target: negTarget,
      capturedAtMs: 1,
      seamContinuity: 'initial',
      truncated: false,
      nodes: [{
        shortId: '1', role: 'input', name: '', automationId: 'pin',
        enabled: true, offscreen: false, password: true, sensitive: true,
        normBox: [150, 50, 120, 40],
        physicalBox: { x: -650, y: 130, width: 120, height: 24 },
        patterns: ['value'], state: '', source: 'uia',
      }],
    }, resolveDeviceControlConfig({ privacy: { maskPaddingPx: 4 } }))
    expect(extractedNeg).toEqual([{ x: -654, y: 126, width: 128, height: 32 }])
    expect(mapMaskRectsToNative(extractedNeg, negBounds)).toEqual([{ left: 146, top: 26, width: 128, height: 32 }])

    // Empty intersections outside the window bounds are dropped; zero-size windows return [].
    expect(mapMaskRectsToNative([{ x: 0, y: 0, width: 50, height: 50 }], offsetBounds)).toEqual([])
    expect(mapMaskRectsToNative([{ x: 450, y: 350, width: 50, height: 50 }], { x: 400, y: 300, width: 0, height: 100 })).toEqual([])

    const many = Array.from({ length: 260 }, () => ({ x: 90, y: 210, width: 50, height: 20 }))
    const masks = mapMaskRectsToNative([
      { x: 100, y: 200, width: 0, height: 10 },
      ...many,
    ], TARGET.bounds)
    expect(masks).toHaveLength(256)
    expect(masks[0]).toEqual({ left: 0, top: 10, width: 40, height: 20 })

    expect(buildSomBadges([], TARGET.bounds, 0)).toEqual([])
    expect(buildSomBadges([], { x: 0, y: 0, width: 0, height: 100 }, 10)).toEqual([])
    const badges = buildSomBadges([
      { shortId: '1', role: 'button', name: 'Save', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 100, 100], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: ['invoke'], state: '', source: 'uia' },
      { shortId: '2', role: 'input', name: '', automationId: '', enabled: true, offscreen: false, password: true, sensitive: true, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: ['value'], state: '', source: 'uia' },
      { shortId: '3', role: 'text', name: '', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: [], state: '', source: 'uia' },
      { shortId: '12345', role: 'button', name: 'Wide', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: ['invoke'], state: '', source: 'uia' },
      { shortId: '4', role: 'button', name: 'Zero', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 0, 0], physicalBox: { x: 100, y: 200, width: 0, height: 0 }, patterns: ['invoke'], state: '', source: 'uia' },
      { shortId: '5', role: 'button', name: 'Cap', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 10, height: 10 }, patterns: ['invoke'], state: '', source: 'uia' },
    ], TARGET.bounds, 1)
    expect(badges).toEqual([{ label: '1', left: 0, top: 0, width: 50, height: 20 }])
    const multi = buildSomBadges([
      { shortId: '2', role: 'input', name: '', automationId: '', enabled: true, offscreen: false, password: true, sensitive: true, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: ['value'], state: '', source: 'uia' },
      { shortId: '3', role: 'text', name: '', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: [], state: '', source: 'uia' },
      { shortId: '12345', role: 'button', name: 'Wide', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 50, height: 20 }, patterns: ['invoke'], state: '', source: 'uia' },
      { shortId: '4', role: 'button', name: 'Zero', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 0, 0], physicalBox: { x: 100, y: 200, width: 0, height: 0 }, patterns: ['invoke'], state: '', source: 'uia' },
      { shortId: '5', role: 'button', name: 'Ok', automationId: '', enabled: true, offscreen: false, password: false, sensitive: false, normBox: [0, 0, 10, 10], physicalBox: { x: 100, y: 200, width: 10, height: 10 }, patterns: ['invoke'], state: '', source: 'uia' },
    ], TARGET.bounds, 10)
    expect(multi).toEqual([{ label: '5', left: 0, top: 0, width: 10, height: 10 }])
  })

  it('validates PNG headers, native error mapping, target records, UIA snapshots, and OCR results', () => {
    expect(isValidPngHeader(makePng(16, 16), 16, 16)).toBe(true)
    expect(isValidPngHeader(makePng(16, 16), 32, 16)).toBe(false)
    expect(isValidPngHeader(makePng(16, 16), 16, 32)).toBe(false)
    expect(isValidPngHeader(makePng(0, 16))).toBe(false)
    expect(isValidPngHeader(Buffer.alloc(10))).toBe(false)
    expect(isValidPngHeader(Buffer.alloc(33))).toBe(false)
    const badChunk = makePng(16, 16)
    badChunk.write('BAD!', 12, 'ascii')
    expect(isValidPngHeader(badChunk)).toBe(false)

    expect(mapNativeError('INPUT_UIPI_BLOCKED', 'blocked').code).toBe('DEVICE_UIPI_BLOCKED')
    expect(mapNativeError('INPUT_INTERRUPTED_BY_USER', 'esc').code).toBe('DEVICE_INTERRUPTED_BY_USER')
    expect(mapNativeError('CAPTURE_TOCTOU_RETRY_REQUIRED', 'moved').code).toBe('DEVICE_TOCTOU_RETRY_REQUIRED')
    expect(mapNativeError('UIA_STALE_SNAPSHOT', 'stale').code).toBe('DEVICE_STALE_SNAPSHOT')
    const cause = new Error('boom')
    expect(mapNativeError('UNKNOWN_CODE', 'oops', cause)).toMatchObject({ code: 'DEVICE_OPERATION_FAILED', cause })

    expect(mapTargetRecord({
      windowHandle: '101', processId: 42, windowClass: 'Notepad', title: 'Untitled',
      appIdentifier: 'notepad.exe', displayAppName: 'notepad',
      bounds: { x: 0, y: 0, width: 800, height: 600 }, dpiScale: 1, foreground: true,
      integrityLevel: 'medium', aumid: 'Microsoft.Notepad',
    }, DeviceId('win32:local')).win32?.aumid).toBe('Microsoft.Notepad')
    expect(mapTargetRecord({
      windowHandle: '102', processId: 42, windowClass: 'Notepad', title: 'Untitled',
      appIdentifier: 'notepad.exe', displayAppName: 'notepad',
      bounds: { x: 0, y: 0, width: 800, height: 600 }, dpiScale: 1, foreground: false,
      integrityLevel: 'unknown', aumid: '',
    }, DeviceId('win32:local')).win32?.aumid).toBeUndefined()
    expect(() => mapTargetRecord({ windowHandle: '0' }, WIN32_DEVICE_ID)).toThrow(/Invalid window record/)

    expect(() => parseUiaSnapshot({})).toThrow(/Invalid snapshot/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, nodes: [], truncated: false, reasons: [1],
    })).toThrow(/Invalid snapshot/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, nodes: [], truncated: false, reasons: [], windowBounds: 'bad',
    })).toThrow(/Invalid windowBounds/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, nodes: [], truncated: false, reasons: [], sensitiveRects: 'bad',
    })).toThrow(/Invalid sensitiveRects/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, nodes: [], truncated: false, reasons: [], sensitiveRects: [{}],
    })).toThrow(/Invalid sensitive rectangle/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, nodes: [{}], truncated: false, reasons: [],
    })).toThrow(/Invalid control node/)
    expect(() => parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, truncated: false, reasons: [],
      nodes: [{ id: '1', name: '', automationId: '', className: '', controlType: 50000, enabled: true, offscreen: false, password: false, patterns: [], bounds: { left: 0, top: 0, width: -1, height: 1 } }],
    })).toThrow(/Invalid control bounds/)

    expect(parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, truncated: false, reasons: [],
      windowBounds: { left: 0, top: 0, width: 100, height: 100 },
      sensitiveRects: [{ left: 0, top: 0, width: 10, height: 10 }],
      nodes: [
        { id: '1', name: 'Root', automationId: '', className: 'Win', controlType: 50032, enabled: true, offscreen: false, password: false, patterns: ['window'], bounds: { left: 0, top: 0, width: 100, height: 100 } },
        { id: '2', parentId: '1', name: 'Ok', automationId: '', className: 'Btn', controlType: 50000, enabled: true, offscreen: false, password: false, patterns: ['invoke'], state: 'toggle=on', bounds: { left: 0, top: 0, width: 10, height: 10 } },
      ],
    }).nodes).toHaveLength(2)
    expect(parseUiaSnapshot({
      snapshotId: 's', windowHandle: '1', processId: 1, truncated: false, reasons: [],
      nodes: [{ id: '1', name: 'Root', automationId: '', className: 'Win', controlType: 50032, enabled: true, offscreen: false, password: false, patterns: ['window'], bounds: { left: 0, top: 0, width: 100, height: 100 } }],
    }).windowBounds).toBeUndefined()

    expect(() => parseOcrResult({})).toThrow(/Invalid OCR result/)
    expect(() => parseOcrResult({
      windowHandle: '1', processId: 1, sourceWidth: 10, sourceHeight: 10,
      region: { left: 0, top: 0, width: 10, height: 10 }, language: 'en-US', text: 'hi', truncated: false, words: [{}],
    })).toThrow(/Invalid OCR word/)
    expect(parseOcrResult({
      windowHandle: '1', processId: 1, sourceWidth: 10, sourceHeight: 10,
      region: { left: 0, top: 0, width: 10, height: 10 }, language: 'en-US', text: 'hi', truncated: false,
      words: [{ text: 'hi', left: 0, top: 0, width: 5, height: 5 }],
    }).words).toHaveLength(1)
  })
})
