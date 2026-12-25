import { describe, expect, it } from 'vitest'
import { ActionId, DeviceId, SegmentId, SnapshotId, TargetId } from '../src/brand.ts'
import { DeviceControlError } from '../src/error.ts'

describe('device-control identities', () => {
  it('brand opaque identifiers without changing their value', () => {
    expect(DeviceId('win11')).toBe('win11')
    expect(TargetId('hwnd-1')).toBe('hwnd-1')
    expect(SnapshotId('snap-1')).toBe('snap-1')
    expect(SegmentId('seg-1')).toBe('seg-1')
    expect(ActionId('act-1')).toBe('act-1')
  })
})

describe('DeviceControlError', () => {
  it('keeps a routable code, the subclass name, and an optional cause', () => {
    const cause = new Error('root')
    const error = new DeviceControlError('blocked', 'DEVICE_PRIVACY_BLOCKED', { cause })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('DeviceControlError')
    expect(error.code).toBe('DEVICE_PRIVACY_BLOCKED')
    expect(error.message).toBe('blocked')
    expect(error.cause).toBe(cause)
    expect(new DeviceControlError('gone', 'DEVICE_DISPOSED').cause).toBeUndefined()
  })
})
