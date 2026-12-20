/** Real Loader startup refusal, sibling liveness, and completed worker cleanup. */
import { writeFile } from 'node:fs/promises'
import { auditStartupEntries, boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import UiaSubprocessFixture from './subprocess.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('UIA failure driver requires its Cordis config')
const ctx = await boot('windows-uia-loader-failure', resolveConfigPath(configPath, undefined))
const subprocess = ctx.subprocess
if (!(subprocess instanceof UiaSubprocessFixture)) {
  await ctx.fiber.dispose()
  throw new Error('UIA failure fixture did not select its external process provider')
}
const warnings: string[] = []
let names: string[] = []
let activeBeforeDisposal = -1
try {
  await auditStartupEntries(ctx, 'windows-uia-loader-failure', (warning) => { warnings.push(warning) })
  names = ctx.tools.getAll().map(tool => tool.name)
  activeBeforeDisposal = subprocess.started - subprocess.exited
} finally {
  await ctx.fiber.dispose()
}
await writeFile('uia-failure-report.json', JSON.stringify({
  warnings, names, activeBeforeDisposal,
  started: subprocess.started, exited: subprocess.exited, operations: subprocess.operations,
  activeAtProviderDisposal: subprocess.activeAtProviderDisposal, waitsAtProviderDisposal: subprocess.waitsAtProviderDisposal,
}))
