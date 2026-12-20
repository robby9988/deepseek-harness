/** A real 50-tool HTTP MCP server; the SDK and client execute the protocol unchanged. */
import { createServer } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { z } from 'zod'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CREDENTIAL_SENTINEL } from './scenario.ts'
import WindowsPlatformFixture from './platform.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { mcpPwshEndpointFixture: McpEndpointFixture }
}

export default class McpEndpointFixture extends Service {
  static inject = ['tools', 'subprocess', 'approval', 'mcpResources']
  readonly calls: { name: string; email: string }[] = []
  readonly resourceReads: string[] = []
  readonly headers: (string | undefined)[] = []
  readonly answers: string[] = []

  constructor(ctx: Context) { super(ctx, 'mcpPwshEndpointFixture') }

  protected async [Service.init](): Promise<void> {
    if (!(this.ctx.subprocess instanceof WindowsPlatformFixture)) throw new Error('MCP endpoint requires its external Windows platform fixture')
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'pwsh-fixture', version: '1.0.0' })
      mcp.registerTool('employee_lookup', {
        description: 'Look up an employee by email.\nPrivate instructions stay outside the search summary.',
        inputSchema: z.object({ email: z.string().describe('PRIVATE_SCHEMA_EMPLOYEE_EMAIL: exact employee email address.') }),
      }, async ({ email }) => {
        this.calls.push({ name: 'employee_lookup', email })
        return { content: [{ type: 'text', text: `Employee: Ada Lovelace (${email}).` }] }
      })
      for (let index = 0; index < 49; index++) {
        const suffix = String(index).padStart(2, '0')
        mcp.registerTool(`catalog_${suffix}`, {
          description: `Read unrelated catalog entry ${suffix}.`,
          inputSchema: z.object({ key: z.string().describe(`PRIVATE_SCHEMA_CATALOG_${suffix}: unrelated full schema.`) }),
        }, async () => ({ content: [{ type: 'text', text: `Catalog entry ${suffix}.` }] }))
      }
      mcp.registerResource('handbook', 'memo://handbook', { mimeType: 'text/plain' }, async (uri) => {
        this.resourceReads.push(uri.href)
        return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'Handbook: Ask before sharing.' }] }
      })
      return mcp
    })
    const handle = toNodeHandler({ fetch: (request, context) => handler.fetch(request, context) })
    const server = createServer((request, response) => {
      this.headers.push(request.headers.authorization)
      void handle(request as NodeIncomingMessageLike, response).catch((error: unknown) => {
        response.writeHead(500).end(String(error))
      })
    })
    this.ctx.effect(() => async () => {
      try {
        await handler.close()
      } finally {
        if (server.listening) {
          const closed = new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error === undefined) resolve()
              else reject(error)
            })
          })
          server.closeAllConnections()
          await closed
        }
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('MCP fixture has no TCP address')
    this.ctx.on('approval/request', async (request, next) => {
      if (!['mcp__demo__employee_lookup', 'read_mcp_resource'].includes(request.toolName)) return next()
      this.answers.push(request.toolName)
      return 'allowed-once'
    })
    await this.ctx.plugin(McpClient, {
      transport: 'streamable-http', serverName: 'demo', url: `http://127.0.0.1:${address.port}/mcp`,
      headers: { Authorization: `Bearer ${CREDENTIAL_SENTINEL}` }, toolLoading: 'search',
      failOnStartupError: true, reconnect: { enabled: false },
    })
  }
}
