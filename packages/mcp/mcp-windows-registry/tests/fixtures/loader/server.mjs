/** Deterministic external MCP server; no Harness implementation is replaced. */
import { createInterface } from 'node:readline'
const input = createInterface({ input: process.stdin })
for await (const line of input) {
  const request = JSON.parse(line)
  if (request.id === undefined) continue
  let result
  switch (request.method) {
    case 'initialize': result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'odr-fixture', version: '1.0.0' } }; break
    case 'ping': result = {}; break
    case 'tools/list': result = { tools: [{ name: 'registry_status', description: 'Read registry fixture state.', inputSchema: { type: 'object', properties: {} } }] }; break
    case 'tools/call': result = { content: [{ type: 'text', text: 'registry connected' }] }; break
    default: throw new Error(`Unexpected MCP method ${request.method}`)
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
}
