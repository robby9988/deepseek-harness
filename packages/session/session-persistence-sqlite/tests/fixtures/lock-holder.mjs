/** Holds a real SQLite writer lock until the Host explicitly releases it. */
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

if (parentPort === null || typeof workerData !== 'string') throw new Error('lock holder requires a database path')
const db = new DatabaseSync(workerData)
db.exec('BEGIN IMMEDIATE')
parentPort.once('message', () => {
  try { db.exec('ROLLBACK') } finally { db.close(); parentPort.close() }
})
parentPort.postMessage('locked')
