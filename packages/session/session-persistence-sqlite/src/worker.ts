/** Private worker bootstrap for Session storage or one-shot SQLite compaction. @module */
import { parentPort, workerData } from 'node:worker_threads'
import { z } from 'zod'
import { runCompaction } from './vacuum.ts'
import { StorageWorker } from './worker-runtime.ts'

const startup = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('storage'), config: z.unknown() }).strict(),
  z.object({ kind: z.literal('compaction'), request: z.unknown() }).strict(),
]).parse(workerData)
if (parentPort === null) throw new Error('SQLite worker requires a parent port')
if (startup.kind === 'storage') {
  void new StorageWorker(parentPort, startup.config).start().catch((error: unknown) => { throw error })
} else {
  try { parentPort.postMessage(runCompaction(startup.request)) }
  finally { parentPort.close() }
}
