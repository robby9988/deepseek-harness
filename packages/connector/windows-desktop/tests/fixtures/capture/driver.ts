/** Real capture tools commit attachments before their image references enter the Session. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-loop'
import UiaSubprocessFixture from '../uia/subprocess.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('Capture Loader driver requires its Cordis config')
const ctx = await boot('windows-capture-loader', resolveConfigPath(configPath, undefined))
const subprocess = ctx.subprocess
if (!(subprocess instanceof UiaSubprocessFixture)) {
  await ctx.fiber.dispose()
  throw new Error('Capture Loader fixture did not select the Windows process peer')
}
const transcript: { text: string; isError: boolean; images: ImageAttachmentRef[] }[] = []
const decisions: string[] = []
const observe = (_sessionId: string, event: SessionEvent): void => {
  if (event.type === 'approval/decided') decisions.push(event.data.outcome)
  if (event.type !== 'tool/result') return
  const message = event.data.message
  transcript.push({
    text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''),
    isError: message.isError ?? false,
    images: message.content.flatMap(block => block.type === 'image' ? [block.attachment] : []),
  })
}
let output = ''
let names: string[] = []
const stored: { ref: ImageAttachmentRef; base64: string }[] = []
try {
  names = ctx.tools.getAll().map(tool => tool.name).sort()
  await ctx.agentLoop.create(brandString<SessionId>('capture-loader'), {
    provider: 'capture-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  output = (await runFixtureTurn(ctx, {
    task: 'Capture window 0x65 in process 42, then capture its center pixel at left 1, top 1, width 1, height 1.',
    onEvent: observe,
  })).output
  for (const ref of transcript.flatMap(result => result.images)) {
    const image = await ctx.attachments.readImage(ref)
    stored.push({ ref: image.ref, base64: Buffer.from(image.data).toString('base64') })
  }
} finally {
  await ctx.fiber.dispose()
}
await writeFile('capture-loader-report.json', JSON.stringify({
  names, output, transcript, decisions, stored, captures: subprocess.captures,
  operations: subprocess.operations, launches: subprocess.launches,
  started: subprocess.started, exited: subprocess.exited,
  activeAtProviderDisposal: subprocess.activeAtProviderDisposal, waitsAtProviderDisposal: subprocess.waitsAtProviderDisposal,
}))
