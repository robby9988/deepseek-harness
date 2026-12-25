/** Opaque device-control identities. @module @deepseek-ai/dsh-device-control/src/brand.ts */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Provider-owned identity of one attached device, unique across registered providers. */
export type DeviceId = Branded<'DeviceId'>

/**
 * Brand a provider device identity without validating it.
 * @param id - identity chosen by the provider implementation.
 * @returns the same string carrying the device identity brand.
 */
export function DeviceId(id: string): DeviceId {
  return id as DeviceId
}

/** Identity of one addressable surface on a device: a window, a virtual display, or an activity. */
export type TargetId = Branded<'TargetId'>

/**
 * Brand a device target identity without validating it.
 * @param id - identity chosen by the provider implementation.
 * @returns the same string carrying the target identity brand.
 */
export function TargetId(id: string): TargetId {
  return id as TargetId
}

/** Identity of one immutable UI tree snapshot returned by `inspectTree`. */
export type SnapshotId = Branded<'SnapshotId'>

/**
 * Brand a UI tree snapshot identity without validating it.
 * @param id - identity minted by the provider for one snapshot.
 * @returns the same string carrying the snapshot identity brand.
 */
export function SnapshotId(id: string): SnapshotId {
  return id as SnapshotId
}

/** Identity of one contiguous visual segment in a burst observation. */
export type SegmentId = Branded<'SegmentId'>

/**
 * Brand a visual segment identity without validating it.
 * @param id - identity minted by the provider for one burst segment.
 * @returns the same string carrying the segment identity brand.
 */
export function SegmentId(id: string): SegmentId {
  return id as SegmentId
}

/** Service-minted identity of one dispatched device action, shared by its result and audit record. */
export type ActionId = Branded<'ActionId'>

/**
 * Brand a device action identity without validating it.
 * @param id - identity minted by the gateway for one dispatched action.
 * @returns the same string carrying the action identity brand.
 */
export function ActionId(id: string): ActionId {
  return id as ActionId
}
