import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { indexedGlobExpression, parseEverythingPaths, tryEverythingGlob } from '../src/everything.ts'
import type { EverythingHost } from '../src/everything.ts'
import type { GlobToolCaps } from '../src/glob.ts'

class ProcessFixture extends SubprocessRuntime {
  text = '"C:\\work\\first.ts"\r\n"C:\\work\\nested\\second.ts"\r\n'
  exitCode = 0
  lossy = false
  spawns: SubprocessSpawnSpec[] = []
  pending = false
  local = true
  exits = true
  terminated = 0
  waited = 0
  terminateFails = false
  override get supportsHostNodeWorkers(): boolean { return this.local }
  override async resolveExecutable(command: string): Promise<string> { return command }
  override async terminalEnvironment() { return { platform: 'windows' as const } }
  override spawnTerminal(): Promise<never> { throw new Error('not a terminal') }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    return {
      control: undefined, stdin: undefined, stdout: undefined, stderr: undefined,
      collected: { stdout: { readFrom: () => ({ text: this.text, lossy: this.lossy, nextOffset: this.text.length }) } },
      done: this.pending
        ? new Promise((resolve) => { spec.signal?.addEventListener('abort', () => { resolve({ exitCode: null, signal: 'SIGTERM' }) }, { once: true }) })
        : Promise.resolve({ exitCode: this.exitCode, signal: null }),
      terminate: () => { this.terminated++; if (this.terminateFails) throw new Error('termination failed') },
      waitForExit: async () => { this.waited++; return this.exits },
    }
  }
}

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

const caps: GlobToolCaps = { sampleOverCapGlobResults: false, maxResults: 100, maxMetaBytes: 65536,
  rawOutputMaxBytes: 10000, graceMs: 20, stderrMaxBytes: 1024, timeoutMs: 1000 }
const options = { executable: 'C:\\tools\\es.exe', maxCandidates: 10, timeoutMs: 1000 }

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(ProcessFixture)
  const process = ctx.subprocess as ProcessFixture
  const controller = new AbortController()
  const callId = brandString<ToolCallId>('index-test')
  const exec: ToolExecution = { name: 'glob', arguments: {}, callId, rootCallId: callId,
    token: Symbol('index-test') as ToolExecutionToken, signal: controller.signal }
  const host: EverythingHost = {
    platform: 'win32', cwd: () => 'C:\\work',
    async realpath(path) { return path },
    async inspect(path) { return { file: true, symlink: false, modified: path.includes('first') ? 20 : 10 } },
  }
  return { ctx, process, controller, exec, host,
    run: (pattern = '**/*.ts') => tryEverythingGlob(ctx, exec, { pattern }, caps, options, host) }
}

describe('optional Everything filename index', () => {
  it('does not use a remote execution world and requires confirmed cleanup even when termination fails', async () => {
    const f = await fixture()
    f.process.local = false
    expect(await f.run()).toBeUndefined()
    expect(f.process.spawns).toHaveLength(0)
    f.process.local = true
    f.process.terminateFails = true
    await expect(f.run()).rejects.toMatchObject({ code: 'SEARCH_FAILED' })
    expect(f.process.waited).toBe(1)
    f.process.terminateFails = false
    f.process.exits = false
    await expect(f.run()).rejects.toMatchObject({ code: 'SEARCH_FAILED' })
    expect(f.process.waited).toBe(2)
  })
  it('matches supported glob semantics and delegates richer syntax to ripgrep', () => {
    for (const [pattern, yes, no] of [
      ['*.ts', ['one.ts', 'deep/one.ts'], ['one.js', 'one.ts/other']],
      ['src/**/*.ts', ['src/a.ts', 'src/deep/a.ts'], ['other/src/a.ts', 'src/a.js']],
      ['src/?.ts', ['src/a.ts', 'src/文.ts'], ['src/ab.ts', 'src/deep/a.ts']],
    ] as const) {
      const regex = new RegExp(indexedGlobExpression(pattern)!, 'u')
      for (const path of yes) expect(regex.test(path)).toBe(true)
      for (const path of no) expect(regex.test(path)).toBe(false)
    }
    for (const pattern of ['[ab].ts', '{src,test}/*.ts', '!*.js', '../*.ts', 'src/**foo', 'src\\*.ts', '/src/*.ts', 'src/']) {
      expect(indexedGlobExpression(pattern)).toBeUndefined()
    }
  })

  it('accepts one CSV column, Unicode and commas while rejecting escaped roots and over-cap output', () => {
    expect(parseEverythingPaths('\uFEFF"C:\\work\\文,件.ts"\r\n', 2)).toEqual(['C:\\work\\文,件.ts'])
    for (const text of ['"C:\\one.ts",12\n', 'relative.ts\n', '\\\\server\\share\\one.ts\n', 'C:\\one.ts:secret\n', 'C:\\one\uFFFD.ts\n']) {
      expect(parseEverythingPaths(text, 2)).toBeUndefined()
    }
    expect(parseEverythingPaths('C:\\one.ts\nC:\\two.ts\n', 1)).toBeUndefined()
  })

  it('uses explicit executable argv and live modification times without traversing the tree', async () => {
    const f = await fixture()
    expect(await f.run()).toEqual(['nested\\second.ts', 'first.ts'])
    const spec = f.process.spawns[0]!
    expect(spec.argv[0]).toBe(options.executable)
    expect(spec.argv).toContain('-argv')
    expect(spec.argv).toContain('65001')
    expect(spec.argv).toContain('11')
    const regex = new RegExp(spec.argv.at(-1)!, 'iu')
    expect(regex.test('C:\\work\\nested\\second.ts')).toBe(true)
    expect(regex.test('C:\\work-other\\second.ts')).toBe(false)
    expect(spec.signal).toBeDefined()
    expect(spec.stdio?.stdout).toEqual({ maxBytes: caps.rawOutputMaxBytes })
  })

  it('does not query for fresh requests, explicit search roots, unsupported globs or non-Windows hosts', async () => {
    const f = await fixture()
    for (const input of [{ pattern: '*.ts', fresh: true }, { pattern: '*.ts', path: 'src' }, { pattern: '[ab]*' }]) {
      expect(await tryEverythingGlob(f.ctx, f.exec, input, caps, options, f.host)).toBeUndefined()
    }
    f.host.platform = 'linux'
    expect(await f.run()).toBeUndefined()
    expect(f.process.spawns).toHaveLength(0)
  })

  it('filters VCS metadata and case-mismatched paths and deduplicates index rows', async () => {
    const f = await fixture()
    f.process.text = 'C:\\work\\.git\\hidden.ts\nC:\\work\\UPPER.TS\nC:\\work\\ok.ts\nC:\\work\\ok.ts\n'
    expect(await f.run('*.ts')).toEqual(['ok.ts'])
  })

  it('falls back for empty, malformed, overflowed, stale, escaped or linked candidates', async () => {
    const f = await fixture()
    for (const text of ['', 'C:\\outside\\a.ts\n', '"C:\\work\\a.ts",10\n']) {
      f.process.text = text
      expect(await f.run()).toBeUndefined()
    }
    f.process.text = 'C:\\work\\a.ts\n'
    f.process.lossy = true
    expect(await f.run()).toBeUndefined()
    f.process.lossy = false
    f.process.exitCode = 8
    expect(await f.run()).toBeUndefined()
    f.process.exitCode = 0
    f.host.inspect = async () => { throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' }) }
    expect(await f.run()).toBeUndefined()
    f.host.inspect = async () => ({ file: true, symlink: true, modified: 0 })
    expect(await f.run()).toBeUndefined()
    f.host.inspect = async () => ({ file: true, symlink: false, modified: 0 })
    f.host.realpath = async path => path.endsWith('a.ts') ? 'C:\\other\\a.ts' : path
    expect(await f.run()).toBeUndefined()
  })

  it('waits for deadline termination before requesting fallback and preserves caller cancellation', async () => {
    const f = await fixture()
    f.process.pending = true
    expect(await tryEverythingGlob(f.ctx, f.exec, { pattern: '*.ts' }, caps, { ...options, timeoutMs: 5 }, f.host)).toBeUndefined()
    const pending = f.run()
    f.controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'SEARCH_ABORTED' })
  })
})
