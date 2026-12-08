/** Real Loader → registry adapter → manager → stdio MCP lifecycle. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/cordis-plugin-loader'

const file = process.argv[2]
if (file === undefined) throw new Error('ODR Loader fixture requires its configuration')
const ctx = await boot('odr-loader', resolveConfigPath(file, undefined))
try {
  let connected = false
  for await (const records of ctx.mcpManager.watch(AbortSignal.timeout(10_000))) {
    const status = records.find(record => record.name === 'odr_demo')?.status
    if (status?.state === 'failed') throw new Error('The registry fixture MCP server failed')
    if (status?.state === 'connected') { connected = true; break }
  }
  if (!connected) throw new Error('The registry server did not connect')
  const before = ctx.tools.getAll().map(tool => tool.name).sort()
  const entry = [...ctx.loader.entries()].find(item => item.options.id === 'registry')
  if (entry === undefined) throw new Error('Registry entry was not loaded')
  await entry.update({ disabled: true })
  await writeFile('registry-report.json', JSON.stringify({ before, after: ctx.tools.getAll().map(tool => tool.name), configured: ctx.mcpManager.list().filter(record => record.configured).map(record => record.name) }))
} finally {
  await ctx.fiber.dispose()
}
