/** HTTP failure facts must survive the Loader, retry policy, and durable Session replay. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import * as Retry from '@deepseek-ai/dsh-llm-retry'
import SessionStore, { Session, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as LlmPiAi from '../src/index.ts'
import { sourceModules } from './composition.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

let root: string | undefined
let context: Context | undefined
const routeModels = { gateway: 'gateway-model', 'openai-codex': 'gpt-5.5' } as const

afterEach(async () => {
  const results = await Promise.allSettled([context?.fiber.dispose(), closeMockServers()])
  context = undefined
  vi.unstubAllEnvs()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  for (const result of results) if (result.status === 'rejected') throw result.reason
})

/** Boot the custom Completions route by default, or the catalog Codex SSE route when selected. */
async function loadComposition(baseURL: string, provider: keyof typeof routeModels = 'gateway'): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-pi-http-failure-'))
  const tokenPayload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } })).toString('base64url')
  vi.stubEnv('PI_HTTP_FAILURE_KEY', provider === 'openai-codex' ? `test.${tokenPayload}.test` : 'test-key')
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-llm'",
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
    '  config:',
    `    root: ${JSON.stringify(join(root, 'sessions'))}`,
    '    compression: none',
    "- name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    `      ${provider}:`,
    ...provider === 'gateway' ? ['        api: openai-completions'] : ['        transport: sse'],
    '        apiKeyEnv: PI_HTTP_FAILURE_KEY',
    `        baseURL: ${baseURL}`,
    '        models:',
    `          - id: ${routeModels[provider]}`,
    '        retryPolicy:',
    '          mode: normal',
    '          maxRetries: 1',
    '          backoff:',
    '            initialDelayMs: 1',
    '            maxDelayMs: 100',
    '            jitterRatio: 0',
    "- name: '@deepseek-ai/dsh-llm-retry'",
    "- name: '@deepseek-ai/dsh-agent-loop'",
    '',
  ].join('\n'))
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = sourceModules(new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlSessionPersistence],
    ['@deepseek-ai/dsh-llm-pi-ai', LlmPiAi],
    ['@deepseek-ai/dsh-llm-retry', Retry],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
  ]))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  expect([...ctx.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)
    .map(entry => entry.options.name)).toEqual([])
  return ctx
}

/** Run one isolated turn on the custom route unless the catalog Codex route is selected. */
async function runTurn(ctx: Context, provider: keyof typeof routeModels = 'gateway'): Promise<Agent> {
  const agent = await ctx.agentLoop.create(brandString<SessionId>('pi-http-failure'), {
    provider, model: routeModels[provider],
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'answer after the gateway recovers' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  return agent
}

/** Read the current generation and reconstruct the model history from persisted events. */
async function replay(ctx: Context, agent: Agent): Promise<Session> {
  await ctx.sessions.flush(agent.session)
  const reader = await ctx.sessionPersistence.open(agent.session.id, 'read')
  try {
    const stored = await reader.read()
    expect(stored.events).toEqual(agent.session.snapshotEvents())
    return Session.fromRestore(reader.id, stored.events, reader.header, reader.inheritedEventCount, stored.eventState)
  } finally {
    await reader.close()
  }
}

describe('pi-ai HTTP failure recovery through Loader and Session persistence', () => {
  it('retries a Codex SSE HTTP 500 after pi-ai strips its status and exposes an upstream 401 message', { timeout: 60_000 }, async () => {
    const reply = {
      id: 'msg_recovery', type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'hello', annotations: [] }],
    }
    const responseEvents = [
      { type: 'response.created', response: { id: 'resp_recovery' } },
      { type: 'response.output_item.added', output_index: 0, item: reply },
      { type: 'response.output_item.done', output_index: 0, item: reply },
      { type: 'response.completed', response: {
        id: 'resp_recovery', status: 'completed', output: [reply],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      } },
    ].map(event => JSON.stringify(event))
    const server = await mockServer([
      { status: 500, headers: { 'request-id': 'codex-request' }, body: JSON.stringify({ error: { message: 'upstream 401' } }) },
      { events: responseEvents },
    ])
    const ctx = await loadComposition(server.url, 'openai-codex')
    const agent = await runTurn(ctx, 'openai-codex')

    expect(server.paths, JSON.stringify(agent.session.snapshotEvents().at(-1)))
      .toEqual(['/codex/responses', '/codex/responses'])
    expect(server.requests[1]).toEqual(server.requests[0])
    const retries = agent.session.snapshotEvents().filter(event => event.type === 'llm/retry')
    expect(retries).toHaveLength(1)
    expect(retries[0]?.data.failure).toEqual({ message: 'upstream 401', code: 'SERVER', status: 500, requestId: 'codex-request' })
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'hello' }] })
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })

  it.each([
    ['context rejection', 500, 'upstream 401: input exceeds the model context window limit'],
    ['invalid request', 500, 'upstream 401: invalid request'],
    ['rate limit', 503, 'upstream 401: rate limit exceeded'],
    ['quota rejection', 502, 'upstream 401: insufficient_quota'],
  ] as const)('ignores the quoted %s when HTTP %s permits retry', { timeout: 60_000 }, async (_label, status, message) => {
    const server = await mockServer([
      { status, headers: { 'request-id': 'gateway-request' }, body: JSON.stringify({ error: { message } }) },
      { events: textEvents },
    ])
    const ctx = await loadComposition(server.url)
    const agent = await runTurn(ctx)

    expect(server.paths, JSON.stringify(agent.session.snapshotEvents().at(-1)))
      .toEqual(['/chat/completions', '/chat/completions'])
    expect(server.requests[1]).toEqual(server.requests[0])
    const retries = agent.session.snapshotEvents().filter(event => event.type === 'llm/retry')
    expect(retries).toHaveLength(1)
    const failureMessage: unknown = expect.stringContaining(message)
    expect(retries[0]?.data).toMatchObject({
      retry: 1, delayMs: 1,
      failure: { code: 'SERVER', status, requestId: 'gateway-request', message: failureMessage },
    })
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'hello' }] })
  })

  it('persists Retry-After and the non-empty request id, then replays only the successful model message', { timeout: 60_000 }, async () => {
    const server = await mockServer([
      {
        status: 429,
        headers: { 'retry-after': '0.025', 'request-id': '', 'x-request-id': 'fallback-request' },
        body: JSON.stringify({ error: { message: 'temporarily busy' } }),
      },
      { events: textEvents },
    ])
    const ctx = await loadComposition(server.url)
    const agent = await runTurn(ctx)

    expect(server.requests).toHaveLength(2)
    const restored = await replay(ctx, agent)
    expect(restored.deriveMessages()).toEqual(agent.session.deriveMessages())
    const retry = restored.snapshotEvents().find(event => event.type === 'llm/retry')
    expect(retry?.data).toMatchObject({
      delayMs: 25,
      failure: { code: 'RATE_LIMIT', status: 429, requestId: 'fallback-request', providerRetryAfterMs: 25 },
    })
    const attempt = restored.snapshotEvents().find(event => event.type === 'assistant/attempt')
    expect(attempt?.type).toBe('assistant/attempt')
    if (attempt?.type !== 'assistant/attempt') throw new Error('the failed attempt was not persisted')
    expect(expandAssistantStream(attempt.data.stream).at(-1)?.chunk).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: retry?.data.failure },
    })
    const messages = restored.deriveMessages().filter(message => message.role === 'assistant')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      content: [{ type: 'text', text: 'hello' }],
      source: { replayState: { response: { kind: 'pi-ai', version: 2, api: 'openai-completions' } } },
    })
  })

  it('keeps an HTTP 401 non-retryable when its body quotes a server failure', { timeout: 60_000 }, async () => {
    const server = await mockServer([
      { status: 401, headers: { 'request-id': 'auth-request' }, body: JSON.stringify({ error: { message: 'upstream 500 rate limit' } }) },
      { events: textEvents },
    ])
    const ctx = await loadComposition(server.url)
    const agent = await runTurn(ctx)

    expect(server.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'llm/retry')).toEqual([])
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH', status: 401, requestId: 'auth-request' } } },
    })
  })

  it('stops when the provider Retry-After exceeds the existing retry policy budget', { timeout: 60_000 }, async () => {
    const server = await mockServer([
      { status: 503, headers: { 'retry-after': '2' }, body: JSON.stringify({ error: { message: 'service unavailable' } }) },
      { events: textEvents },
    ])
    const ctx = await loadComposition(server.url)
    const agent = await runTurn(ctx)

    expect(server.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'llm/retry')).toEqual([])
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER', status: 503, providerRetryAfterMs: 2000 } } },
    })
  })
})
