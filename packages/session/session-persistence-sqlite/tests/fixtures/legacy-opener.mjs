/** Built-package import holder with stdin barriers for ownership handoff. @module */
import { Context } from '@deepseek-ai/cordis'
import { createInterface } from 'node:readline'
import { syncBuiltinESMExports } from 'node:module'
import workerThreads from 'node:worker_threads'
import * as persistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'

const [root, id, access, pause] = process.argv.slice(2)
const ctx = new Context()
const legacy = new Context()
const lines = createInterface({ input: process.stdin })
const commands = lines[Symbol.asyncIterator]()
const NativeWorker = workerThreads.Worker
const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
if (pause === 'import') {
  // The actual worker.cjs still runs under plain Node. Only this subprocess adds a preload at its native SQL boundary.
  workerThreads.Worker = class extends NativeWorker {
    constructor(entry, options) {
      super(entry, options?.workerData?.kind === 'storage' ? {
        ...options,
        workerData: { ...options.workerData, fixtureBarrier: barrier.buffer, fixtureSessionId: id },
        execArgv: ['--import', new URL('./import-pause.mjs', import.meta.url).href],
      } : options)
    }
  }
  syncBuiltinESMExports()
}
try {
  if (pause === 'start') {
    process.stdout.write('ready\n')
    await commands.next()
  }
  if (pause === 'pause') {
    // A real legacy writer owns the artifact lease independently of SQLite's execution location.
    // The parent releases this barrier or kills this process; neither path reaches into a worker.
    await legacy.plugin(jsonl, { root, compression: 'none' })
    const held = await legacy.sessionPersistence.open(id, 'write')
    process.stdout.write('owned\n')
    await commands.next()
    await held.close()
    await legacy.fiber.dispose()
  }
  await ctx.plugin(persistence, { root, compression: 'none' })
  try {
    const opening = ctx.sessionPersistence.open(id, access)
    // The read remains owned by the provider during the independent contention probe and its cleanup.
    void opening.catch(() => {})
    if (pause === 'import') {
      void commands.next().then(() => {
        Atomics.store(barrier, 0, 1)
        Atomics.notify(barrier, 0)
      })
    }
    if (pause === 'wait') {
      const probe = new Context()
      try {
        await probe.plugin(persistence, { root, compression: 'none' })
        try {
          await using unexpected = await probe.sessionPersistence.open(id, 'write')
          throw new Error('Legacy owner did not retain its artifact lease')
        } catch (error) {
          if (error.name !== 'SessionAlreadyOwnedError') throw error
          process.stdout.write('contended\n')
        }
      } finally { await probe.fiber.dispose() }
    }
    await using handle = await opening
    process.stdout.write('opened\n')
    await commands.next()
  } catch (error) {
    process.stdout.write(`${error.name}\n`)
    // The suite asserts on the name; the message and cause go to the inherited stderr for diagnosis.
    process.stderr.write(`legacy opener ${access} ${id}: ${String(error)}${error.cause === undefined ? '' : ` (cause: ${String(error.cause)})`}\n`)
  }
} finally {
  try { await ctx.fiber.dispose() }
  finally { await legacy.fiber.dispose() }
  lines.close()
  process.stdin.destroy()
  workerThreads.Worker = NativeWorker
  syncBuiltinESMExports()
}
