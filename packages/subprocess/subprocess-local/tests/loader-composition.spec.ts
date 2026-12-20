/** Provider configuration, real child bytes, and teardown through a YAML Loader composition. */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.ts'
import LocalSubprocessRuntime from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function setup(asyncSpill: boolean | undefined) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subprocess-loader-'))
  roots.push(root)
  const path = join(root, 'cordis.yml')
  await writeFile(path, [
    '- name: cordis:subprocess-local',
    ...asyncSpill === undefined ? [] : [
      '  config:',
      `    asyncSpill: ${String(asyncSpill)}`,
      '    asyncSpillBufferBytes: 32768',
    ],
    '',
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  // Keep the source-plane provider real while Loader owns row validation,
  // service publication, and disposal through its documented builtin seam.
  ctx.loader.builtins['subprocess-local'] = LocalSubprocessRuntime
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  const provider = ctx.subprocess as LocalSubprocessRuntime
  provider.internals.spillDir = root
  return { root, ctx, provider }
}

describe('local subprocess through cordis.yml', () => {
  it.each([undefined, false, true])('preserves a 20 MiB spill digest and exact tail with asyncSpill=%s', async (asyncSpill) => {
    const { root, ctx, provider } = await setup(asyncSpill)
    expect(provider.config).toMatchObject({
      asyncSpill: asyncSpill ?? false,
      asyncSpillBufferBytes: asyncSpill === undefined ? 65_536 : 32_768,
    })
    const block = Buffer.alloc(64 * 1024)
    for (let index = 0; index < block.length; index++) block[index] = index % 251
    const blocks = 320
    const digest = createHash('sha256')
    for (let index = 0; index < blocks; index++) digest.update(block)
    const handle = ctx.subprocess.spawn({
      argv: [process.execPath, '-e', [
        "const { once } = require('node:events');",
        'const block = Buffer.alloc(64 * 1024);',
        'for (let i = 0; i < block.length; i++) block[i] = i % 251;',
        '(async () => {',
        '  for (let i = 0; i < 320; i++) {',
        "    if (!process.stdout.write(block)) await once(process.stdout, 'drain');",
        '  }',
        "  process.stderr.write('complete\\n');",
        '})().catch(error => { console.error(error); process.exitCode = 1; });',
      ].join('\n')],
      cwd: root,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: block.length, spill: { maxBytes: 32 * 1024 * 1024 } },
        stderr: { maxBytes: 128, spill: { maxBytes: 1024 } },
      },
      graceMs: 10_000,
    })
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    await expect(handle.waitForExit()).resolves.toBe(true)
    const output = handle.collected.stdout!.readFrom(0)
    expect(output).toMatchObject({ text: block.toString('utf8'), nextOffset: blocks * block.length, lossy: true })
    expect(output.spillPath).toBeDefined()
    const full = await readFile(output.spillPath!)
    expect(full.length).toBe(20 * 1024 * 1024)
    expect(createHash('sha256').update(full).digest('hex')).toBe(digest.digest('hex'))
    expect(handle.collected.stderr!.readFrom(0)).toEqual({ text: 'complete\n', nextOffset: 9, lossy: false })
    await ctx.fiber.dispose()
    expect(ctx.subprocess).toBeUndefined()
    expect(handle.collected.stdout!.readFrom(output.nextOffset)).toMatchObject({ text: '', nextOffset: output.nextOffset, lossy: false })
  })

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid asynchronous step %s', (asyncSpillBufferBytes) => {
    expect(() => LocalSubprocessRuntime.Config({ asyncSpill: true, asyncSpillBufferBytes })).toThrow()
    expect(() => resolveConfig({ asyncSpill: true, asyncSpillBufferBytes })).toThrow('asyncSpillBufferBytes')
  })

  it('keeps direct spill configuration independent of Windows containment and startup limits', () => {
    expect(resolveConfig({ asyncSpill: true })).toEqual({
      asyncSpill: true,
      asyncSpillBufferBytes: 65_536,
      windowsJobRequired: false,
      windowsJobLimits: undefined,
      windowsTerminalStartupMs: 10_000,
    })
    expect(() => resolveConfig({ asyncSpill: true, windowsTerminalStartupMs: 2_147_483_648 }))
      .toThrow('windowsTerminalStartupMs')
  })
})
