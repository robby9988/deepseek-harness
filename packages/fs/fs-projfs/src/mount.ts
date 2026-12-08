/** Internal native mount lifecycle; same-package tests use this source module. */
import type { Config } from './index.ts'
import { ProjfsError } from './error.ts'
import { createProjection } from './projection.ts'
import type { ProjectionLimits } from './projection.ts'
import { loadProjfsNative } from './native.ts'
import type { ProjfsNative, ProjectionMount } from './native.ts'

/**
 * Start a bounded resource projection through the native platform boundary.
 * @param config - explicit deployment-owned mount and immutable resource settings.
 * @param load - optional native boundary for cross-platform contract tests.
 * @returns an active lifecycle handle, or undefined when disabled.
 */
export async function mountResources(config: Config,
  load: () => Promise<ProjfsNative> = loadProjfsNative): Promise<ProjectionMount | undefined> {
  if (!config.enabled) return undefined
  if (config.mountRoot === undefined || config.mountRoot.trim() === '') throw new ProjfsError('ProjFS requires an explicit fresh mountRoot', 'PROJFS_CONFIGURATION')
  const limits: ProjectionLimits = { maxFileBytes: config.maxFileBytes ?? 4 * 1024 * 1024,
    maxTotalBytes: config.maxTotalBytes ?? 64 * 1024 * 1024,
    maxEntries: config.maxEntries ?? 10000, maxEnumerations: config.maxEnumerations ?? 128 }
  for (const [field, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new ProjfsError(`ProjFS ${field} must be a positive safe integer`, 'PROJFS_CONFIGURATION')
  }
  if (limits.maxFileBytes > 64 * 1024 * 1024 || limits.maxTotalBytes > 512 * 1024 * 1024
    || limits.maxEntries > 100000 || limits.maxEnumerations > 4096) {
    throw new ProjfsError('ProjFS configuration exceeds hard allocation or enumeration ceilings', 'PROJFS_CONFIGURATION')
  }
  const native = await load()
  const callbacks = createProjection(config.resources ?? [], limits, native.names)
  try { return await native.start(config.mountRoot, callbacks) } catch (error) { callbacks.close(); throw error }
}
