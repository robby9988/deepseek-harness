/** Real HTTP MCP boundary shared by the Loader and shipped headless search scenarios. */
import { createServer } from 'node:http'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { z } from 'zod'

/** The complete catalog deliberately exceeds the default search page size. */
export const SEARCH_FIXTURE_TOOL_COUNT = 50

/** Running external server; callers own its lifetime from the moment startup succeeds. */
export interface SearchMcpFixture {
  readonly url: string
  readonly calls: { name: string; email: string }[]
  close(): Promise<void>
}

/** Start a stateless MCP endpoint with one employee tool and 49 unrelated tools. */
export async function startSearchMcpFixture(): Promise<SearchMcpFixture> {
  const calls: SearchMcpFixture['calls'] = []
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'search-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    mcp.registerTool('employee_lookup', {
      description: 'Look up an employee by email.\nAdditional employee instructions stay outside the search summary.',
      inputSchema: z.object({ email: z.string().describe('PRIVATE_SCHEMA_EMPLOYEE_EMAIL: exact employee email address.') }),
    }, async ({ email }) => {
      calls.push({ name: 'employee_lookup', email })
      return { content: [{ type: 'text', text: `Employee: Ada Lovelace (${email}).` }] }
    })
    for (let index = 0; index < SEARCH_FIXTURE_TOOL_COUNT - 1; index++) {
      const suffix = String(index).padStart(2, '0')
      mcp.registerTool(`catalog_${suffix}`, {
        description: `Read unrelated catalog entry ${suffix}.`,
        inputSchema: z.object({ key: z.string().describe(`PRIVATE_SCHEMA_CATALOG_${suffix}: full arguments remain private until loaded.`) }),
      }, async () => ({ content: [{ type: 'text', text: `Catalog entry ${suffix}.` }] }))
    }
    return mcp
  })
  const handle = toNodeHandler({ fetch: (request, context) => handler.fetch(request, context) })
  const server = createServer((request, response) => {
    void handle(request as NodeIncomingMessageLike, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  const closeServer = async (): Promise<void> => {
    if (!server.listening) return
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
    server.closeAllConnections()
    await closed
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('MCP search fixture has no TCP address')
    return {
      url: `http://127.0.0.1:${address.port}/mcp`,
      calls,
      async close() {
        try {
          await handler.close()
        } finally {
          await closeServer()
        }
      },
    }
  } catch (error) {
    try {
      await handler.close()
    } finally {
      await closeServer()
    }
    throw error
  }
}
