/** Fresh-process diagnostic for persistence latency and process-wide worker memory. @module */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { MessageId, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as production from '@deepseek-ai/dsh-session-persistence-sqlite'
import * as inline from './fixtures/inline-plugin.ts'

const mode = process.argv[2]
if (mode !== 'worker' && mode !== 'inline') throw new Error('Expected worker or inline')
const count = 2048
const batchSize = 32
const events: SessionEvent[] = Array.from({ length: count }, (_, index) => ({
  type: 'user/message', seq: SessionSeq(index), time: index, surfaceOp: 'append',
  data: freezeMessage({ id: MessageId(`measurement-${index}`), role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: `Event ${index}. `.repeat(200) }] }),
}))
const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-worker-perf-'))
const context = new Context()
try {
  await context.plugin(mode === 'worker' ? production : inline, { root, compression: 'zstd', coldAfterDays: 0 })
  globalThis.gc?.()
  const baselineRss = process.memoryUsage().rss
  const started = performance.now()
  const writer = await context.sessionPersistence.create({ version: SESSION_FORMAT_VERSION,
    id: SessionId('measurement'), createdAt: 0, isSeeded: false })
  await writer.flush()
  const opened = performance.now()
  for (let offset = 0; offset < events.length; offset += batchSize) await writer.append(events.slice(offset, offset + batchSize))
  await writer.flush()
  const appended = performance.now()
  const snapshot = await writer.read()
  assert.equal(snapshot.events.length, count)
  const read = performance.now()
  for (let iteration = 0; iteration < 100; iteration++) assert.equal((await writer.read(count - 50, 50)).events.length, 50)
  const tails = performance.now()
  await nextTurn()
  globalThis.gc?.()
  process.stdout.write(`${JSON.stringify({ mode, events: count, jsonBytes: Buffer.byteLength(JSON.stringify(events)),
    batchSize, startupMs: opened - started, appendMs: appended - opened, readMs: read - appended,
    tail100Ms: tails - read, baselineRss, steadyRss: process.memoryUsage().rss,
    peakRss: process.resourceUsage().maxRSS * 1024 })}\n`)
  await writer.close()
} finally {
  try { await context.fiber.dispose() }
  finally { await rm(root, { recursive: true, force: true }) }
}
