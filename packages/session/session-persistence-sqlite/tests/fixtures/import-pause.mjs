/** Pause a real built worker inside legacy import; the process owns this test-only instrumentation. */
import { readFileSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { workerData } from 'node:worker_threads'

const barrier = workerData.fixtureBarrier
const id = workerData.fixtureSessionId
if (!(barrier instanceof SharedArrayBuffer) || typeof id !== 'string') throw new Error('Missing importer fixture barrier')
delete workerData.fixtureBarrier
delete workerData.fixtureSessionId

const state = new Int32Array(barrier)
const insertSession = readFileSync(new URL('../../resources/sql/store/insert-session.sql', import.meta.url), 'utf8')
const prepare = DatabaseSync.prototype.prepare
DatabaseSync.prototype.prepare = function (sql, ...options) {
  const statement = Reflect.apply(prepare, this, [sql, ...options])
  if (sql === insertSession) {
    const run = statement.run.bind(statement)
    statement.run = (...bindings) => {
      if (bindings[0] === id) {
        // Import owns both native leases and has already inserted its Segment in the open transaction.
        // Write the barrier acknowledgement before parking this isolate.
        writeSync(1, 'importing\n')
        Atomics.wait(state, 0, 0)
      }
      return run(...bindings)
    }
  }
  return statement
}
