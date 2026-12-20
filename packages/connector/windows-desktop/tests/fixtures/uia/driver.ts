/** Real Loader/AgentLoop UIA round trip and independent external-state report. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-loop'
import UiaSubprocessFixture from './subprocess.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('UIA Loader driver requires its Cordis config')
const ctx = await boot('windows-uia-loader', resolveConfigPath(configPath, undefined))
const subprocess = ctx.subprocess
if (!(subprocess instanceof UiaSubprocessFixture)) {
  await ctx.fiber.dispose()
  throw new Error('UIA Loader fixture did not select its external Windows process provider')
}
let output = ''
let names: string[] = []
const transcript: { name: string; text: string; isError: boolean }[] = []
const decisions: string[] = []
const calls = new Map<string, string>()
const observe = (_sessionId: string, event: SessionEvent): void => {
  if (event.type === 'approval/decided') {
    decisions.push(event.data.outcome)
    return
  }
  if (event.type === 'tool/call') {
    calls.set(event.data.callId, event.data.name)
    return
  }
  if (event.type !== 'tool/result') return
  const message = event.data.message
  const name = calls.get(message.toolCallId)
  if (name === undefined) throw new Error('UIA tool result has no preceding logged call')
  transcript.push({
    name, text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''),
    isError: message.isError ?? false,
  })
}
try {
  names = ctx.tools.getAll().map(tool => tool.name).sort()
  await ctx.agentLoop.create(brandString<SessionId>('uia-loader'), {
    provider: 'uia-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  output = (await runFixtureTurn(ctx, {
    task: 'Set Report status to 已审核 🌏, then refresh the tree and invoke Apply status.', onEvent: observe,
  })).output
} finally {
  await ctx.fiber.dispose()
}
await writeFile('uia-loader-report.json', JSON.stringify({
  names, output, transcript, decisions,
  actions: subprocess.actions, operations: subprocess.operations, launches: subprocess.launches,
  started: subprocess.started, exited: subprocess.exited,
  activeAtProviderDisposal: subprocess.activeAtProviderDisposal, waitsAtProviderDisposal: subprocess.waitsAtProviderDisposal,
}))
