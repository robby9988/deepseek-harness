import type { DeviceCapabilities, DeviceTarget, PhysicalRect, UiNode, UiTreeSnapshot, VisualObservation } from '../src/types.ts'
import { DeviceId, SegmentId, SnapshotId, TargetId } from '../src/brand.ts'

export const DEVICE = DeviceId('win11')
export const TARGET = TargetId('hwnd-1')
export const SNAPSHOT = SnapshotId('snap-1')

export const CAPABILITIES: DeviceCapabilities = {
  supportsBackgroundSemantics: true,
  supportsBoundedMessageFallback: true,
  supportsPointerFallback: true,
  supportsHardwareKillSwitch: true,
  supportsOverlayPreview: true,
  supportsMultiFrameBurst: true,
  supportsLocalOcr: true,
  supportsVirtualDisplay: false,
  supportsTouchGestures: false,
}

export function rect(x: number, y: number, width: number, height: number): PhysicalRect {
  return { x, y, width, height }
}

export function target(overrides: Partial<DeviceTarget> = {}): DeviceTarget {
  return {
    deviceId: DEVICE,
    targetId: TARGET,
    kind: 'windows-desktop',
    title: 'Untitled - Notepad',
    appIdentifier: 'notepad.exe',
    displayAppName: 'Notepad',
    bounds: rect(0, 0, 1000, 800),
    dpiScale: 1,
    foreground: true,
    ...overrides,
  }
}

export function node(overrides: Partial<UiNode> & { shortId: string }): UiNode {
  return {
    role: 'button',
    name: '',
    automationId: '',
    enabled: true,
    offscreen: false,
    password: false,
    sensitive: false,
    normBox: [0, 0, 100, 50],
    physicalBox: rect(0, 0, 100, 50),
    patterns: ['invoke'],
    state: '',
    source: 'uia',
    ...overrides,
  }
}

export function snapshot(overrides: Partial<UiTreeSnapshot> = {}): UiTreeSnapshot {
  return {
    snapshotId: SNAPSHOT,
    target: target(),
    capturedAtMs: 1,
    seamContinuity: 'aligned',
    nodes: [],
    truncated: false,
    ...overrides,
  }
}

export function visual(overrides: Partial<VisualObservation> = {}): VisualObservation {
  return { segments: [], quiet: true, observedMs: 100, ...overrides }
}

export function segmentId(id: string): SegmentId {
  return SegmentId(id)
}
