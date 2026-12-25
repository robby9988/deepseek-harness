/** Out-of-band privacy screening: target deny-list and sensitive-region masking. */
import type { DeviceControlConfig } from './config.ts'
import { DeviceControlError } from './error.ts'
import type { DeviceTarget, PhysicalRect, UiTreeSnapshot } from './types.ts'

/**
 * Normalize an application identifier, window class, or package name for deny-list matching.
 * @param value - identifier as reported by a provider.
 * @returns trimmed, lowercased text without a trailing `.exe`.
 */
export function normalizeIdentifier(value: string): string {
  const trimmed = value.trim().toLowerCase()
  return trimmed.endsWith('.exe') ? trimmed.slice(0, -4) : trimmed
}

/**
 * Report whether a normalized identifier matches any entry of a normalized list.
 * An entry matches when the identifier contains it, so `keepass` also blocks `keepassxc`.
 * @param identifier - normalized identifier under test.
 * @param entries - normalized list entries.
 * @returns true when any entry is a substring of the identifier.
 */
export function identifierBlocked(identifier: string, entries: readonly string[]): boolean {
  return entries.some(entry => identifier.includes(entry))
}

/**
 * Report why a target is denied, checking `appIdentifier`, `win32.windowClass`, `win32.aumid`, and
 * `mobile.packageName` against the normalized deny-lists.
 * @param target - target about to be inspected, captured, observed, operated, or listed.
 * @param config - resolved settings with the normalized deny-lists.
 * @returns the denied identifier kind and value, or `undefined` when the target is allowed.
 */
export function targetBlockReason(target: DeviceTarget, config: DeviceControlConfig): string | undefined {
  const app = normalizeIdentifier(target.appIdentifier)
  if (identifierBlocked(app, config.privacy.blockedApps)) return `application "${app}"`
  if (target.win32 !== undefined) {
    const windowClass = normalizeIdentifier(target.win32.windowClass)
    if (identifierBlocked(windowClass, config.privacy.blockedWindowClasses)) return `window class "${windowClass}"`
    if (target.win32.aumid !== undefined) {
      const aumid = normalizeIdentifier(target.win32.aumid)
      if (identifierBlocked(aumid, config.privacy.blockedPackages)) return `application user model id "${aumid}"`
    }
  }
  if (target.mobile !== undefined) {
    const packageName = normalizeIdentifier(target.mobile.packageName)
    if (identifierBlocked(packageName, config.privacy.blockedPackages) || identifierBlocked(packageName, config.privacy.blockedApps)) {
      return `package "${packageName}"`
    }
  }
  return undefined
}

/**
 * Refuse a password manager, credential, UAC, lock, or otherwise denied target before any read or write.
 * @param target - target about to be inspected, captured, observed, or operated.
 * @param config - resolved settings with the normalized deny-lists.
 * @throws DeviceControlError `DEVICE_PRIVACY_BLOCKED` when any identifier matches a denied entry.
 */
export function assertTargetAllowed(target: DeviceTarget, config: DeviceControlConfig): void {
  const reason = targetBlockReason(target, config)
  if (reason !== undefined) throw new DeviceControlError(`device-control: ${reason} is blocked by the privacy deny-list`, 'DEVICE_PRIVACY_BLOCKED')
}

/**
 * Refuse a mobile package before `launch_app`; the package becomes a target after launch, so the check runs first.
 * @param packageName - mobile package name the action would launch.
 * @param config - resolved settings with the normalized deny-lists.
 * @throws DeviceControlError `DEVICE_PRIVACY_BLOCKED` when the package matches a denied entry.
 */
export function assertPackageAllowed(packageName: string, config: DeviceControlConfig): void {
  const normalized = normalizeIdentifier(packageName)
  if (identifierBlocked(normalized, config.privacy.blockedPackages) || identifierBlocked(normalized, config.privacy.blockedApps)) {
    throw new DeviceControlError(`device-control: package "${normalized}" is blocked by the privacy deny-list`, 'DEVICE_PRIVACY_BLOCKED')
  }
}

function union(a: PhysicalRect, b: PhysicalRect): PhysicalRect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

function intersects(a: PhysicalRect, b: PhysicalRect): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height
}

function sameRect(a: PhysicalRect, b: PhysicalRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/**
 * Merge overlapping or touching rectangles until none share an edge; identical rectangles collapse to one.
 * @param rects - padded, clamped rectangles.
 * @returns disjoint physical rectangles in first-seen order.
 */
function mergeRects(rects: readonly PhysicalRect[]): PhysicalRect[] {
  let merged = [...rects]
  for (let changed = true; changed;) {
    changed = false
    const next: PhysicalRect[] = []
    for (const rect of merged) {
      let overlapping: PhysicalRect | undefined
      for (const existing of next) {
        if (intersects(existing, rect)) {
          overlapping = existing
          break
        }
      }
      if (overlapping === undefined) {
        next.push(rect)
        continue
      }
      const combined = union(overlapping, rect)
      if (!sameRect(combined, overlapping)) changed = true
      next[next.indexOf(overlapping)] = combined
    }
    merged = next
  }
  return merged
}

/**
 * Collect the rectangles a provider must mask in any image of this target: every `password` or
 * `sensitive` control's physical box padded by `maskPaddingPx`, clamped to the target bounds, then
 * deduplicated and merged.
 * @param snapshot - UI tree snapshot of the target about to be captured.
 * @param config - resolved settings carrying the padding.
 * @returns disjoint physical rectangles inside the target bounds.
 */
export function extractSensitiveMaskRects(snapshot: UiTreeSnapshot, config: DeviceControlConfig): PhysicalRect[] {
  const { bounds } = snapshot.target
  const padding = config.privacy.maskPaddingPx
  const padded: PhysicalRect[] = []
  for (const node of snapshot.nodes) {
    if (!node.password && !node.sensitive) continue
    const box = node.physicalBox
    const x = Math.max(bounds.x, Math.floor(box.x - padding))
    const y = Math.max(bounds.y, Math.floor(box.y - padding))
    const right = Math.min(bounds.x + bounds.width, Math.ceil(box.x + box.width + padding))
    const bottom = Math.min(bounds.y + bounds.height, Math.ceil(box.y + box.height + padding))
    if (right > x && bottom > y) padded.push({ x, y, width: right - x, height: bottom - y })
  }
  return mergeRects(padded)
}
