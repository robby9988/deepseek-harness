import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { Config } from '../src/index.ts'
import { McpOAuthCredentials, oauthRecord, type McpOAuthGrant } from '../src/oauth-credentials.ts'
import { OAuthSchema } from '../src/oauth-options.ts'
import { createTransport } from '../src/transport.ts'

let seen: string[] = []
let proxy: Server
let proxyUrl: string

beforeAll(async () => {
  proxy = createServer((request, response) => {
    seen.push(`REQ ${request.url ?? ''}`)
    response.writeHead(502); response.end('fake-proxy')
  })
  proxy.on('connect', (request, socket) => {
    seen.push(`CONNECT ${request.url ?? ''}`)
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); socket.end()
  })
  const a = await new Promise<AddressInfo>((r) => { proxy.listen(0, '127.0.0.1', () => { r(proxy.address() as AddressInfo) }) })
  proxyUrl = `http://127.0.0.1:${String(a.port)}`
})
afterAll(async () => { await new Promise<void>((r) => { proxy.close(() => { r() }) }) })

/** The launch environment of a user who exported one proxy for both schemes. */
function proxyEnv(): { get(name: string): { value: string } | undefined } {
  return { get: name => (name === 'HTTP_PROXY' || name === 'HTTPS_PROXY' ? { value: proxyUrl } : undefined) }
}
async function observe(run: () => Promise<unknown>): Promise<string[]> {
  seen = []
  const dispose = await installProxyFromEnvironment(proxyEnv(), () => undefined)
  try { await run().catch(() => undefined) } finally { await dispose() }
  return seen
}

/** Records sockets for complete JSON responses without expiring idle connections during the case. */
async function socketWorld() {
  const requests: Array<{ socket: Socket; authorization: string | undefined }> = []
  const failures: unknown[] = []
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      failures.push(error)
      response.writeHead(500).end()
    })
  })
  server.keepAliveTimeout = 0
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      server.closeAllConnections()
    })
  })
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body: Buffer[] = []
    for await (const chunk of request) {
      if (!(chunk instanceof Uint8Array)) throw new Error('Expected request bytes')
      body.push(Buffer.from(chunk))
    }
    const message = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), method: z.literal('ping') })
      .parse(JSON.parse(Buffer.concat(body).toString()))
    requests.push({ socket: request.socket, authorization: request.headers.authorization })
    response.writeHead(200, { 'content-type': 'application/json', 'keep-alive': 'timeout=600' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }))
  }
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Socket fixture did not bind TCP')
  return { url: new URL(`http://127.0.0.1:${address.port}/mcp`), requests, failures }
}

/** Store one valid grant without an unrelated authorization exchange. */
async function storedGrant(url: URL) {
  const ctx = new Context()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-http-reuse-'))
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(dir, { recursive: true, force: true }) }
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, 'credentials.yaml'), watch: false })
  const credentials = new McpOAuthCredentials(ctx, OAuthSchema({ credentialKey: 'mcp-client/reuse' }))
  const grant: McpOAuthGrant = {
    version: 1, type: 'mcp-oauth-grant', id: randomUUID(), serverUrl: url.href, issuer: url.origin,
    clientKey: 'mcp-client/reuse-client', clientId: 'reuse-fixture',
    tokens: { access_token: 'socket-reuse-fixture', token_type: 'Bearer' },
  }
  await ctx.credentials.modifyRecord(credentials.key, async () => oauthRecord(grant))
  return { credentials, grant }
}

describe('mcp streamable-http egress', () => {
  it('goes through the proxy', async () => {
    const t = new StreamableHTTPClientTransport(new URL('http://mcp-probe.invalid/mcp'))
    onTestFinished(() => t.close())
    const observed = await observe(() => t.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
    expect(observed.join('|')).toContain('mcp-probe.invalid')
  })

  it.each(['plain', 'oauth'] as const)('reuses HTTP connections within and across transport generations (%s)', async (authentication) => {
    const world = await socketWorld()
    const oauth = authentication === 'oauth' ? await storedGrant(world.url) : undefined
    const config = Config({ transport: 'streamable-http', serverName: 'reuse', url: world.url.href })

    async function sendBatch(): Promise<Set<Socket>> {
      const lifetime = new AbortController()
      const auth = oauth?.credentials.transport(oauth.grant, lifetime.signal, globalThis.fetch)
      const transport = createTransport(config, auth?.fetch, auth?.authProvider)
      const replies: unknown[] = []
      transport.onmessage = message => replies.push(message)
      onTestFinished(async () => { lifetime.abort(); await transport.close() })
      try {
        await transport.start()
        const start = world.requests.length
        const count = 8
        for (let id = 0; id < count; id++) await transport.send({ jsonrpc: '2.0', id, method: 'ping' })
        expect(replies).toEqual(Array.from({ length: count }, (_, id) => ({ jsonrpc: '2.0', id, result: {} })))
        const requests = world.requests.slice(start)
        expect(requests).toHaveLength(count)
        expect(requests.map(request => request.authorization))
          .toEqual(Array.from({ length: count }, () => oauth === undefined ? undefined : 'Bearer ' + oauth.grant.tokens.access_token))
        const sockets = new Set(requests.map(request => request.socket))
        expect(sockets.size).toBeLessThan(count)
        return sockets
      } finally {
        lifetime.abort()
        await transport.close()
      }
    }

    const first = await sendBatch()
    const second = await sendBatch()
    expect(world.failures).toEqual([])
    expect([...second].some(socket => first.has(socket))).toBe(true)
  })
})
