/** Resolve the shared storage/compaction worker in source and installed builds. @module */
import { fileURLToPath } from 'node:url'

/**
 * Select the adjacent compiled worker, or bootstrap its TypeScript source during development.
 * @param moduleUrl - URL of the calling persistence module.
 * @returns Node worker entry point.
 */
export function sqliteWorkerEntry(moduleUrl: string): string | URL {
  if (!moduleUrl.endsWith('.ts')) return fileURLToPath(new URL('./worker.cjs', moduleUrl))
  const source = new URL('./worker.ts', moduleUrl).href
  const loader = `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}; register(); await import(${JSON.stringify(source)})`
  return new URL(`data:text/javascript,${encodeURIComponent(loader)}`)
}
