/** Guard the metadata bytes spent discovering 50 MCP tools through the real request path. */

import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { WORKLOAD } from './workload.ts'
import type { DiscoveryMode } from './workload.ts'
import type { DiscoveryReport } from './prompt-cost.worker.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'mcp-tool-discovery', 'prompt-cost.worker.js')
const WORKER_TIMEOUT_MS = 30_000

async function run(mode: DiscoveryMode): Promise<DiscoveryReport> {
  const outcome = await runBuiltBenchmarkWorker<DiscoveryReport>({
    worker: WORKER, args: [mode], timeoutMs: WORKER_TIMEOUT_MS,
  })
  if (outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0 || outcome.report === undefined) {
    throw new Error('MCP discovery worker failed: ' + JSON.stringify(outcome))
  }
  return outcome.report
}

it('keeps search discovery below one quarter of eager initial metadata for 50 tools', async () => {
  const eager = await run('eager')
  const onDemand = await run('on-demand')
  const search = await run('search')
  console.log(JSON.stringify({
    benchmark: 'mcp-tool-discovery/prompt-cost',
    measurement: 'UTF-8 bytes of JSON {system, tools}; token counts use the repository heuristic, not provider usage',
    offeredTools: WORKLOAD.toolCount,
    reports: [eager, onDemand, search],
    searchToEagerRatio: search.initial.payloadBytes / eager.initial.payloadBytes,
    searchToOnDemandRatio: search.initial.payloadBytes / onDemand.initial.payloadBytes,
    maximumSearchToEagerRatio: WORKLOAD.maxSearchToEagerRatio,
  }))

  expect(eager.initial.toolNames).toHaveLength(WORKLOAD.toolCount)
  expect(onDemand.initial.toolNames).toHaveLength(1)
  expect(search.initial.toolNames).toHaveLength(2)
  expect(onDemand.selected.toolNames).toHaveLength(2)
  expect(search.selected.toolNames).toHaveLength(3)
  expect(search.selected.toolNames).toContain(WORKLOAD.selectedPublicName)
  expect(search.initial.payloadBytes / eager.initial.payloadBytes).toBeLessThanOrEqual(WORKLOAD.maxSearchToEagerRatio)
})
