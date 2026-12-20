/** Real app/Loader/AgentLoop round trip for the optional Windows desktop plugin. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-loop'
import WindowsSubprocessFixture from './subprocess.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('Desktop loader driver requires its Cordis config')
const ctx = await boot('windows-desktop-loader', resolveConfigPath(configPath, undefined))
const subprocess = ctx.subprocess
if (!(subprocess instanceof WindowsSubprocessFixture)) {
  await ctx.fiber.dispose()
  throw new Error('Desktop Loader fixture did not select its external Windows provider')
}
let output = ''
let names: string[] = []
const transcript: { type: string; name: string; text: string; isError: boolean }[] = []
const calls = new Map<string, string>()
const observe = (_sessionId: string, event: SessionEvent): void => {
  if (event.type === 'tool/call') {
    calls.set(event.data.callId, event.data.name)
    return
  }
  if (event.type !== 'tool/result') return
  const message = event.data.message
  const name = calls.get(message.toolCallId)
  if (name === undefined) throw new Error('Desktop tool result has no preceding logged call')
  transcript.push({
    type: event.type,
    name,
    text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''),
    isError: message.isError ?? false,
  })
}
try {
  names = ctx.tools.getAll().map(tool => tool.name).sort()
  await ctx.agentLoop.create(brandString<SessionId>('desktop-loader'), {
    provider: 'desktop-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  output = (await runFixtureTurn(ctx, { task: 'List the running desktop processes.', onEvent: observe })).output
} finally {
  await ctx.fiber.dispose()
}
await writeFile('./desktop-loader-report.json', JSON.stringify({
  names,
  output,
  transcript,
  operations: subprocess.operations,
  started: subprocess.started,
  exited: subprocess.exited,
  activeAtProviderDisposal: subprocess.activeAtProviderDisposal,
  waitsAtProviderDisposal: subprocess.waitsAtProviderDisposal,
  launches: subprocess.launches,
}))
