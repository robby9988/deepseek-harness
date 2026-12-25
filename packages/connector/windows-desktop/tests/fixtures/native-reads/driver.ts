/** Real Loader and AgentLoop record foreground reads and allowlisted notices before inference. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-loop'
import Peer from '../notifications/subprocess.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('Native reads Loader requires its Cordis config')
const ctx = await boot('windows-native-reads-loader', resolveConfigPath(configPath, undefined))
const peer = ctx.subprocess
if (!(peer instanceof Peer)) throw new Error('Native reads Loader requires its Windows process fixture')
const events: SessionEvent[] = []
let output = ''
try {
  await ctx.agentLoop.create(brandString<SessionId>('native-reads-loader'), { provider: 'native-reads-fixture', model: 'fixture' }, { cwd: process.cwd() })
  output = (await runFixtureTurn(ctx, { task: 'Check the foreground window and handle any requested review draft.', onEvent: (_id, event) => { events.push(event) } })).output
} finally { await ctx.fiber.dispose() }
await writeFile('native-reads-report.json', JSON.stringify({ output, events, operations: peer.operations,
  started: peer.started, exited: peer.exited, activeAtProviderDisposal: peer.activeAtProviderDisposal }))
