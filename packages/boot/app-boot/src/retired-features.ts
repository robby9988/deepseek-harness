/** Compatibility for persisted profile patches targeting explicitly removed built-in features. */
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'

// Exact package names only: third-party plugins and similarly named packages keep normal Loader validation.
const RETIRED_FEATURE_PACKAGES = new Set([
  '@deepseek-ai/dsh-acp',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-ai/dsh-action-cards',
  '@deepseek-ai/dsh-anonymous-user-id',
  '@deepseek-ai/dsh-client-product-analytics',
  '@deepseek-ai/dsh-client-ui-action-cards',
  '@deepseek-ai/dsh-client-ui-creation-recommendations',
  '@deepseek-ai/dsh-client-ui-plugin-recommendations',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-computer-use',
  '@deepseek-ai/dsh-creation-recommendations',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-cua-macos',
  '@deepseek-ai/dsh-cua-mcp',
  '@deepseek-ai/dsh-cua-windows',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  '@deepseek-ai/dsh-experimental-client-ui-cot-translation',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
  '@deepseek-ai/dsh-experimental-cot-translation-bundle',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-session-inspector',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-translator',
  '@deepseek-ai/dsh-host-product-telemetry-otel',
  '@deepseek-ai/dsh-otel',
  '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
  '@deepseek-ai/dsh-plugin-recommendations',
  '@deepseek-ai/dsh-session-log-deepseek',
  '@deepseek-ai/dsh-session-telemetry',
  '@deepseek-ai/dsh-session-telemetry-otel',
  '@deepseek-ai/dsh-session-title-all-prompts-llm',
  '@deepseek-ai/dsh-skill-badge',
])

// Stable row ids from the former shipped bundles. A caller-owned replacement with the same id takes precedence.
const RETIRED_FEATURE_ROWS = new Set([
  'acp',
  'acp-app-startup',
  'action-cards',
  'client-ui-action-cards',
  'client-ui-creation-recommendations',
  'client-ui-plugin-recommendations',
  'cot-translation',
  'creation-recommendations',
  'cua-macos',
  'cua-mcp',
  'cua-mcp-computer-use',
  'cua-mcp-provider',
  'cua-mcp-provider-windows',
  'cua-provider-registry',
  'cua-windows',
  'desktop-product-telemetry',
  'optional-session-title-all-prompts',
  'otel',
  'plugin-package-inventory-deepseek',
  'plugin-recommendations',
  'product-analytics',
  'session-inspector',
  'session-log-deepseek',
  'session-telemetry-otel',
  'skill-badge',
  'translator',
  'ui-cua',
  'ui-settings-session-log',
])

function retiredPackage(name: unknown): boolean {
  if (typeof name !== 'string' || !name.startsWith('@deepseek-ai/')) return false
  return RETIRED_FEATURE_PACKAGES.has(name.split('/').slice(0, 2).join('/'))
}

function groupRow(row: { name?: unknown; group?: unknown }): boolean {
  return row.group === true || row.name === 'cordis:group' || row.name === '@deepseek-ai/cordis-plugin-group'
}

function entryObject(value: unknown): value is EntryOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function childRows(row: EntryOptions): EntryOptions[] | undefined {
  if (groupRow(row)) return Array.isArray(row.config) ? row.config as EntryOptions[] : undefined
  if (row.name !== '@deepseek-ai/dsh-agent-preset') return undefined
  const config: unknown = row.config
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
  const plugins: unknown = (config as { plugins?: unknown }).plugins
  return Array.isArray(plugins) ? plugins as EntryOptions[] : undefined
}

function collectIds(rows: readonly EntryOptions[], ids: Set<string>, groups?: Set<string>): void {
  for (const row of rows) {
    // Malformed ordinary entries remain for Loader to diagnose.
    if (!entryObject(row)) continue
    if (typeof row.id === 'string') {
      ids.add(row.id)
      if (groupRow(row)) groups?.add(row.id)
    }
    const children = childRows(row)
    if (children !== undefined) collectIds(children, ids, groups)
  }
}

function collectOwners(rows: readonly EntryOptions[], owners: Map<string, string>): void {
  for (const row of rows) {
    if (!entryObject(row)) continue
    if (typeof row.id === 'string') owners.set(row.id, row.name)
    // Preset children mount in a separate tree and cannot identify an outer overlay's target.
    if (groupRow(row) && Array.isArray(row.config)) collectOwners(row.config as EntryOptions[], owners)
  }
}

function filterRows(rows: EntryOptions[], removed: Set<string>): EntryOptions[] {
  return rows.filter((row) => {
    if (!entryObject(row)) return true
    if (retiredPackage(row.name)) {
      collectIds([row], removed)
      return false
    }
    const children = childRows(row)
    if (children !== undefined) {
      const retained = filterRows(children, removed)
      if (groupRow(row)) row.config = retained
      else (row.config as { plugins: EntryOptions[] }).plugins = retained
    }
    return true
  })
}

/**
 * Remove explicit retired built-in plugin rows from a detached profile or preset composition.
 * Nested plugin lists belong only to groups and the official agent-preset declaration.
 * Other missing modules, malformed entries, and user-owned data keep their original failure behavior.
 * @param entries Caller-owned entries; no input is mutated.
 * @returns Detached entries without retired package implementations.
 */
export function retireProfileEntries(entries: readonly EntryOptions[]): EntryOptions[] {
  return filterRows(structuredClone(entries) as EntryOptions[], new Set())
}

/**
 * Adapt old profile patches without rewriting their files or reactivating removed features.
 * Exact retired package insertions and orphaned overrides for the old built-in row ids disappear.
 * An explicitly retained plugin reusing an old id still receives its overrides; unrelated missing
 * ids and packages still reach Loader and retain their ordinary warning or startup failure.
 * @param patches All layers in application order; caller-owned values remain unchanged.
 * @returns Detached patches suitable for composition, config dumps, and profile reloads.
 */
export function retireProfilePatches(patches: readonly PatchOptions[]): PatchOptions[] {
  const copied = structuredClone(patches) as PatchOptions[]
  const removed = new Set(RETIRED_FEATURE_ROWS)
  const retainedIds = new Set<string>()
  const groups = new Set<string>()
  const owners = new Map<string, string>()
  const emptiedInsertions = new Set<PatchOptions>()
  for (const patch of copied) {
    if (Array.isArray(patch.insert)) {
      const originalCount = patch.insert.length
      patch.insert = filterRows(patch.insert, removed)
      if (originalCount > 0 && patch.insert.length === 0) emptiedInsertions.add(patch)
      collectIds(patch.insert, retainedIds, groups)
    }
    if (typeof patch.id === 'string' && groupRow(patch)) groups.add(patch.id)
  }
  for (const patch of copied) {
    if (Array.isArray(patch.insert)) collectOwners(patch.insert, owners)
    const owner = patch.name !== undefined ? patch.name : patch.id === undefined ? undefined : owners.get(patch.id)
    const config: unknown = patch.config
    // A group replacement can carry entries without repeating its original group marker.
    if (Array.isArray(config) && (groupRow(patch) || (patch.id !== undefined && groups.has(patch.id)))) {
      patch.config = filterRows(config as EntryOptions[], removed)
      collectIds(patch.config as EntryOptions[], retainedIds, groups)
      collectOwners(patch.config as EntryOptions[], owners)
    } else if (owner === '@deepseek-ai/dsh-agent-preset'
      && typeof config === 'object' && config !== null && 'plugins' in config && Array.isArray(config.plugins)) {
      // A config-only overlay inherits its declared owner's interpretation of `plugins`.
      config.plugins = filterRows(config.plugins as EntryOptions[], removed)
    }
  }
  return copied.filter((patch) => {
    if (retiredPackage(patch.name)) return false
    if (patch.id !== undefined && removed.has(patch.id) && !retainedIds.has(patch.id) && patch.name === undefined) return false
    return !emptiedInsertions.has(patch)
  })
}
