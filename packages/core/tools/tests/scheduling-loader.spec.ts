/** YAML-loaded scheduling with real files, recorded tool order, and caller-local policy. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk, ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it } from 'vitest'
import ToolsService, { defineTool } from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** External model fixture emits one admitted batch, then consumes its settled results. */
class SchedulingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly calls: readonly ToolCallBlock[]) { super() }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    this.requests.push(options)
    if (this.requests.length === 1) {
      for (const [index, block] of this.calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'block-end', index, block }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SCHEDULING_COMPLETE' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

function call(id: string, name: string, args: Record<string, string>): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>(id), name, arguments: JSON.stringify(args) }
}

/** A deterministic external I/O hold that reaches quiescence when its caller cancels. */
async function held(signal: AbortSignal, release: Promise<void>): Promise<void> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const onAbort = (): void => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try { await Promise.race([release, cancelled.promise]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

interface FixtureState {
  readonly started: string[]
  readonly prepared: string[]
  readonly policy: string[]
  readonly completed: string[]
  readonly releases: Map<string, PromiseWithResolvers<undefined>>
  readonly startedSignals: Map<string, PromiseWithResolvers<undefined>>
  readonly finishedSignals: Map<string, PromiseWithResolvers<undefined>>
  readonly allPrepared: PromiseWithResolvers<undefined>
  readonly readRelease: PromiseWithResolvers<undefined>
  readonly acquisitionsStarted: PromiseWithResolvers<undefined>
  acquisitions: number
}

async function setup(
  mode: boolean | undefined,
  calls: readonly ToolCallBlock[],
  expectedPreparations = 0,
  deniedCall?: string,
) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tools-scheduling-loader-'))
  roots.push(root)
  await writeFile(join(root, 'shared.txt'), 'shared contents')
  const state: FixtureState = {
    started: [], prepared: [], policy: [], completed: [], releases: new Map(), startedSignals: new Map(), finishedSignals: new Map(),
    allPrepared: Promise.withResolvers<undefined>(), readRelease: Promise.withResolvers<undefined>(),
    acquisitionsStarted: Promise.withResolvers<undefined>(), acquisitions: 0,
  }
  for (const item of calls) {
    state.releases.set(item.id, Promise.withResolvers<undefined>())
    state.startedSignals.set(item.id, Promise.withResolvers<undefined>())
    state.finishedSignals.set(item.id, Promise.withResolvers<undefined>())
  }
  const adapter = new SchedulingAdapter(calls)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include,
    llm: LlmRuntime,
    sessions: SessionStore,
    projections: SessionProjectionRegistry,
    prompt: SystemPrompt,
    tools: ToolsService,
    native: NativeRegistry,
    agents: AgentRegistry,
    loop: AgentLoop,
    fixture: {
      name: 'scheduling-fixture',
      inject: ['tools', 'llm'],
      apply(inner: Context) {
        inner.llm.registerAdapter(['scheduling-fixture'], adapter)
        inner.on('tools/pre-execute', async (exec, next) => {
          state.policy.push(exec.callId)
          return exec.callId === deniedCall ? { kind: 'deny', reason: 'fixture policy denial' } : next()
        })
        inner.on('tools/post-execute', async (exec, _result, next) => {
          state.completed.push(exec.callId)
          return next()
        })
        inner.tools.register(defineTool({
          name: 'write_fixture', description: 'Write one fixture file.',
          parameters: { file: { type: 'string', required: true }, content: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          accessMode: 'write', lockKeys: args => [join(root, args.file)],
          async execute(args, exec) {
            state.started.push(exec.callId)
            state.startedSignals.get(exec.callId)!.resolve(undefined)
            await held(exec.signal, state.releases.get(exec.callId)!.promise)
            await writeFile(join(root, args.file), args.content, { signal: exec.signal })
            state.finishedSignals.get(exec.callId)!.resolve(undefined)
            return args.content
          },
        }))
        const acquire = async (file: string, signal: AbortSignal): Promise<string> => {
          state.acquisitions++
          state.acquisitionsStarted.resolve(undefined)
          await held(signal, state.readRelease.promise)
          return readFile(join(root, file), { encoding: 'utf8', signal })
        }
        inner.tools.register(defineTool({
          name: 'read_fixture', description: 'Read a fixture file through a cancellable acquisition.',
          parameters: { file: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          accessMode: 'read', lockKeys: args => [join(root, args.file)], isConcurrencySafe: () => true,
          execute: (args, exec) => acquire(args.file, exec.signal),
          async prepareRead(args, exec) {
            state.prepared.push(exec.callId)
            if (state.prepared.length === expectedPreparations) state.allPrepared.resolve(undefined)
            return { scope: state, key: root, run: signal => acquire(args.file, signal) }
          },
        }))
      },
    },
  })
  const yaml = [
    '- name: cordis:llm', '- name: cordis:sessions', '- name: cordis:projections',
    '- name: cordis:prompt', '  config:', '    personaPrefix: scheduling fixture', '- name: cordis:tools',
    ...mode === undefined ? [] : ['  config:', `    resourceScheduling: ${String(mode)}`, `    singleflight: ${String(mode)}`],
    '- name: cordis:native', '- name: cordis:agents', '- name: cordis:loop', '  config:', '    agents: []',
    '- name: cordis:fixture', '',
  ].join('\n')
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, yaml)
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  const agent = await ctx.agentLoop.create(brandString<SessionId>('scheduling-loader'), {
    provider: 'scheduling-fixture', model: 'fixture',
  })
  const settled = Promise.withResolvers<undefined>()
  ctx.on('agent/status', ({ agent: subject, status }) => {
    if (subject === agent && status === 'idle') settled.resolve(undefined)
  })
  const start = (): void => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run the fixture batch' }], source: { kind: 'user' } }))
  }
  return { root, ctx, agent, state, adapter, start, settled: settled.promise }
}

function resultOrder(agent: Agent): string[] {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'tool/result')
    .map(event => event.data.message.source.callId)
}

describe('tools scheduling through cordis.yml', () => {
  it.each([undefined, false])('keeps writes exclusive with flags=%s', async (mode) => {
    const calls = [call('first', 'write_fixture', { file: 'a.txt', content: 'a' }), call('second', 'write_fixture', { file: 'b.txt', content: 'b' })]
    const fixture = await setup(mode, calls)
    expect(fixture.ctx.tools.config.resourceScheduling).toBe(false)
    expect(fixture.ctx.tools.config.singleflight).toBe(false)
    fixture.start()
    await fixture.state.startedSignals.get('first')!.promise
    expect(fixture.state.started).toEqual(['first'])
    fixture.state.releases.get('first')!.resolve(undefined)
    await fixture.state.startedSignals.get('second')!.promise
    expect(fixture.state.completed).toEqual(['first'])
    fixture.state.releases.get('second')!.resolve(undefined)
    await fixture.settled
    expect(await readFile(join(fixture.root, 'a.txt'), 'utf8')).toBe('a')
    expect(await readFile(join(fixture.root, 'b.txt'), 'utf8')).toBe('b')
    expect(resultOrder(fixture.agent)).toEqual(['first', 'second'])
  })

  it('overlaps distinct writes while committing results in model order', async () => {
    const fixture = await setup(true, [
      call('first', 'write_fixture', { file: 'a.txt', content: 'a' }),
      call('second', 'write_fixture', { file: 'b.txt', content: 'b' }),
    ])
    fixture.start()
    await Promise.all([...fixture.state.startedSignals.values()].map(gate => gate.promise))
    expect(fixture.state.started).toEqual(['first', 'second'])
    expect(fixture.state.policy).toEqual(['first', 'second'])
    fixture.state.releases.get('second')!.resolve(undefined)
    await fixture.state.finishedSignals.get('second')!.promise
    expect(resultOrder(fixture.agent)).toEqual([])
    fixture.state.releases.get('first')!.resolve(undefined)
    await fixture.settled
    expect(fixture.state.completed).toEqual(['first', 'second'])
    expect(resultOrder(fixture.agent)).toEqual(['first', 'second'])
    expect(await readFile(join(fixture.root, 'a.txt'), 'utf8')).toBe('a')
    expect(await readFile(join(fixture.root, 'b.txt'), 'utf8')).toBe('b')
    const events = fixture.agent.session.snapshotEvents()
    const assistant = events.findIndex(event => event.type === 'assistant/message')
    expect(events.findIndex(event => event.type === 'tool/call')).toBeGreaterThan(assistant)
    expect(fixture.adapter.requests[1]?.messages.filter(message => message.role === 'tool').map(message => message.toolCallId))
      .toEqual(['first', 'second'])
    await fixture.ctx.fiber.dispose()
    expect(fixture.ctx.tools).toBeUndefined()
  })

  it('keeps same-file writes ordered through their durable results', async () => {
    const fixture = await setup(true, [
      call('first', 'write_fixture', { file: 'same.txt', content: 'first value' }),
      call('second', 'write_fixture', { file: 'same.txt', content: 'second value' }),
    ])
    fixture.start()
    await fixture.state.startedSignals.get('first')!.promise
    expect(fixture.state.started).toEqual(['first'])
    fixture.state.releases.get('first')!.resolve(undefined)
    await fixture.state.startedSignals.get('second')!.promise
    expect(resultOrder(fixture.agent)).toEqual(['first'])
    fixture.state.releases.get('second')!.resolve(undefined)
    await fixture.settled
    expect(await readFile(join(fixture.root, 'same.txt'), 'utf8')).toBe('second value')
    expect(resultOrder(fixture.agent)).toEqual(['first', 'second'])
  })

  it.each([undefined, false, true])('settles duplicate reads per caller with flags=%s', async (mode) => {
    const fixture = await setup(mode, [call('one', 'read_fixture', { file: 'shared.txt' }), call('two', 'read_fixture', { file: 'shared.txt' })], 2)
    fixture.start()
    if (mode === true) await fixture.state.allPrepared.promise
    await fixture.state.acquisitionsStarted.promise
    fixture.state.readRelease.resolve(undefined)
    await fixture.settled
    expect(fixture.state.acquisitions).toBe(mode === true ? 1 : 2)
    expect(fixture.state.prepared).toEqual(mode === true ? ['one', 'two'] : [])
    expect(fixture.state.policy).toEqual(['one', 'two'])
    expect(fixture.state.completed).toEqual(['one', 'two'])
    expect(resultOrder(fixture.agent)).toEqual(['one', 'two'])
    expect(fixture.adapter.requests[1]?.messages.filter(message => message.role === 'tool').map(message => message.content))
      .toEqual([[{ type: 'text', text: 'shared contents' }], [{ type: 'text', text: 'shared contents' }]])
  })

  it('runs policy for a denied duplicate without admitting it to acquisition sharing', async () => {
    const fixture = await setup(true, [call('one', 'read_fixture', { file: 'shared.txt' }), call('denied', 'read_fixture', { file: 'shared.txt' })], 1, 'denied')
    fixture.start()
    await fixture.state.allPrepared.promise
    fixture.state.readRelease.resolve(undefined)
    await fixture.settled
    expect(fixture.state.acquisitions).toBe(1)
    expect(fixture.state.prepared).toEqual(['one'])
    expect(fixture.state.policy).toEqual(['one', 'denied'])
    const results = fixture.agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
    expect(results.map(event => event.data.message.isError)).toEqual([false, true])
    expect(resultOrder(fixture.agent)).toEqual(['one', 'denied'])
  })
})
