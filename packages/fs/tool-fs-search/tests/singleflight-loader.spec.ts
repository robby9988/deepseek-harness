/** YAML-loaded glob shares real ripgrep acquisition after each caller's directory access. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { type ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import { ToolReadSingleflight } from '@deepseek-ai/dsh-tools/src/singleflight.ts'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ToolFsSearch from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []
const releases: (() => void)[] = []
const batches: Promise<unknown>[] = []
const signal = new AbortController().signal

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await Promise.allSettled(batches.splice(0))
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Observe batch rejection immediately and keep ownership until teardown joins it. */
function startBatch(ctx: Context, input: Parameters<ToolsService['execute']>[0]): ReturnType<ToolsService['execute']> {
  const pending = ctx.tools.execute(input)
  batches.push(pending.then(() => undefined, () => undefined))
  return pending
}

async function setup(singleflight: boolean | undefined) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-glob-shared-loader-')))
  roots.push(root)
  await writeFile(join(root, 'first.txt'), 'first contents')
  await writeFile(join(root, 'second.txt'), 'second contents')
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include, projections: SessionProjectionRegistry, sessions: SessionStore,
    prompt: SystemPrompt, tools: ToolsService, native: NativeRegistry,
    files: LocalFileSystem, directory: WorkingDirectory,
    process: LocalSubprocessRuntime, search: ToolFsSearch,
  })
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- name: cordis:projections', '- name: cordis:sessions', '- name: cordis:prompt',
    '- name: cordis:tools', '  config:', '    executionMetrics: true',
    ...singleflight === undefined ? [] : [`    singleflight: ${String(singleflight)}`],
    '- name: cordis:native', '- name: cordis:files', '  config:', `    cwd: ${JSON.stringify(root)}`,
    '- name: cordis:directory', '  config:', `    defaultDirectory: ${JSON.stringify(root)}`,
    '- name: cordis:process', '- name: cordis:search', '  config:', '    sampleOverCapGlobResults: false', '',
  ].join('\n'))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  const id = brandString<SessionId>('glob-caller')
  const session = ctx.sessions.create(id, { meta: { cwd: root } })
  // This direct caller uses a live Session; unrelated loop operations fail if touched.
  // All providers and policies exercised by the YAML composition remain real.
  const unsupportedOperation = (): never => { throw new Error('this caller fixture does not drive the Agent loop') }
  const agent: Agent = {
    id, session, ctx, inject: vi.fn(),
    options: {}, model: unsupportedModel(), inbox: unsupportedInbox(), status: 'idle',
    send: unsupportedOperation, followup: unsupportedOperation, steer: unsupportedOperation,
    cancel: unsupportedOperation, runMaintenance: unsupportedOperation, whenIdle: unsupportedOperation,
  }
  return { ctx, root, agent }
}

function call(id: string, pattern = '*.txt'): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(id), name: 'glob', arguments: JSON.stringify({ pattern }) }
}

/** Hold observed child completion, preserving the real subprocess and its range ownership. */
function holdAcquisitions(ctx: Context, expected: number) {
  const release = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<undefined>()
  releases.push(() => { release.resolve(undefined) })
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  let count = 0
  const spawn = vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
    const handle = original(spec)
    count += 1
    if (count === expected) started.resolve(undefined)
    return {
      stdin: handle.stdin, stdout: handle.stdout, stderr: handle.stderr, control: handle.control,
      collected: handle.collected,
      done: handle.done.then(async (outcome) => { await release.promise; return outcome }),
      terminate: () => { handle.terminate() },
      waitForExit: bound => handle.waitForExit(bound),
    } satisfies SubprocessHandle
  })
  return { spawn, started: started.promise, release: () => { release.resolve(undefined) } }
}

function joinedAcquisition(): Promise<void> {
  const joined = Promise.withResolvers<undefined>()
  // oxlint-disable-next-line typescript/unbound-method -- the spy reapplies the original receiver
  const original = ToolReadSingleflight.prototype.join
  vi.spyOn(ToolReadSingleflight.prototype, 'join').mockImplementation(function (this: ToolReadSingleflight, ...args) {
    const result = original.apply(this, args)
    if (result.hit) joined.resolve(undefined)
    return result
  })
  return joined.promise
}

describe('glob prepared reads through cordis.yml', () => {
  it.each([undefined, false, true])('preserves results and each directory access with singleflight=%s', async (enabled) => {
    const { ctx, agent } = await setup(enabled)
    const acquire = holdAcquisitions(ctx, enabled === true ? 1 : 2)
    const ensure = vi.spyOn(ctx.workingDirectory, 'ensure')
    const metrics: ToolExecutionMetrics[] = []
    ctx.on('tools/metrics', (metric) => { metrics.push(metric) })
    const joined = enabled === true ? joinedAcquisition() : acquire.started
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], agent, signal })
    await Promise.all([joined, acquire.started])
    expect(ensure).toHaveBeenCalledTimes(2)
    expect(acquire.spawn).toHaveBeenCalledTimes(enabled === true ? 1 : 2)
    acquire.release()
    const result = await pending
    expect(result.results.map(item => item.callId)).toEqual(['first', 'second'])
    for (const item of result.results) {
      expect(item.result).toMatchObject({ isError: false, value: { root: '.' } })
      expect(item.result).toHaveProperty('value.paths', expect.arrayContaining(['first.txt', 'second.txt']))
    }
    expect(result.results[0]?.result.content).toEqual(result.results[1]?.result.content)
    expect(metrics.map(metric => metric.singleflightHit)).toEqual([false, enabled === true])
    expect(ctx.tools.config.singleflight).toBe(enabled === true)
    await ctx.fiber.dispose()
    expect(ctx.tools).toBeUndefined()
  })

  it('does not reuse a prior result when the next caller resolves another directory', async () => {
    const { ctx, root, agent } = await setup(true)
    const other = join(root, 'other')
    await mkdir(other)
    await writeFile(join(other, 'other.txt'), 'different workspace')
    const acquire = holdAcquisitions(ctx, 2)
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.callId === 'second') await ctx.workingDirectory.set(agent, other)
      return next()
    })
    const metrics: ToolExecutionMetrics[] = []
    ctx.on('tools/metrics', (metric) => { metrics.push(metric) })
    const pending = startBatch(ctx, { calls: [call('first'), call('second')], agent, signal })
    await acquire.started
    expect(acquire.spawn.mock.calls.map(([spec]) => spec.cwd)).toEqual([root, other])
    acquire.release()
    const result = await pending
    expect(result.results[0]?.result).toHaveProperty('value.paths', expect.arrayContaining(['first.txt', 'second.txt']))
    expect(result.results[1]?.result).toMatchObject({ value: { paths: ['other.txt'] } })
    expect(metrics.map(metric => metric.singleflightHit)).toEqual([false, false])
  })

  it('rejects a duplicate whose own directory-access policy denies it', async () => {
    const { ctx, agent } = await setup(true)
    const acquire = holdAcquisitions(ctx, 1)
    const denied = Promise.withResolvers<undefined>()
    let accesses = 0
    ctx.on('working-directory/access', (_request, next) => {
      accesses += 1
      if (accesses === 2) {
        denied.resolve(undefined)
        throw new Error('directory access denied for this caller')
      }
      return next()
    })
    const pending = startBatch(ctx, { calls: [call('allowed'), call('denied')], agent, signal })
    await Promise.all([acquire.started, denied.promise])
    acquire.release()
    const result = await pending
    expect(acquire.spawn).toHaveBeenCalledOnce()
    expect(accesses).toBe(2)
    expect(result.results).toMatchObject([
      { callId: 'allowed', result: { isError: false } },
      { callId: 'denied', result: { isError: true, error: { message: 'directory access denied for this caller' } } },
    ])
  })
})
