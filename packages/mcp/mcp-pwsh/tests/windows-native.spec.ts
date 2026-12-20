import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { relayFrames } from '../src/relay.ts'
import { commonSource } from '../src/scripts/common.ts'
import { relayScript } from '../src/scripts/relay.ts'

const windows = process.platform === 'win32'
const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const fixture = fileURLToPath(new URL('./fixtures/native-pipe.ps1', import.meta.url))
const bootstrap = '$i=[Console]::OpenStandardInput(); $b=[IO.MemoryStream]::new(); while (($c=$i.ReadByte()) -ne 10) { if ($c -lt 0 -or $b.Length -ge 262144) { throw "Invalid relay source" }; $b.WriteByte([byte]$c) }; $s=[Text.Encoding]::ASCII.GetString($b.ToArray()); $b.Dispose(); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))))'

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Expected a JSON object, received ${JSON.stringify(value)}`)
  return value as Record<string, unknown>
}

interface Outcome {
  code: number | null
  signal: NodeJS.Signals | null
}

class NativeChild {
  readonly child: ChildProcessWithoutNullStreams
  readonly records: unknown[] = []
  readonly exited: Promise<Outcome>
  private readonly queue: unknown[] = []
  private pending: { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined
  private ended = false
  private failure: Error | undefined
  private stderr = ''

  constructor(args: readonly string[]) {
    this.child = spawn(executable, [...args], { stdio: 'pipe', windowsHide: true })
    const completed = Promise.withResolvers<Outcome>()
    this.exited = completed.promise
    // A spawn failure can arrive while the caller is awaiting its first protocol message.
    void this.exited.catch(() => {})
    const fail = (cause: unknown): void => {
      this.failure = cause instanceof Error ? cause : new Error(String(cause))
      this.rejectPending(this.failure)
    }
    const decoder = relayFrames(16_384 + 256, (value) => {
      this.records.push(value)
      if (this.records.length > 32) throw new Error('Native fixture emitted too many messages')
      if (this.pending === undefined) this.queue.push(value)
      else {
        const pending = this.pending
        this.pending = undefined
        clearTimeout(pending.timer)
        pending.resolve(value)
      }
    })
    this.child.stdout.on('data', (chunk: Buffer) => { try { decoder.push(chunk) } catch (cause) { fail(cause) } })
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8192) })
    this.child.stdin.on('error', fail)
    this.child.once('error', (error) => { fail(error); completed.reject(error) })
    this.child.once('close', (code, signal) => {
      this.ended = true
      try { decoder.finish() } catch (cause) { fail(cause) }
      this.rejectPending(new Error(`PowerShell exited before its next message (${code}, ${signal}): ${this.stderr}`))
      completed.resolve({ code, signal })
    })
  }

  get pid(): number {
    const pid = this.child.pid
    if (pid === undefined) throw new Error('The native PowerShell process did not start')
    return pid
  }

  async send(value: unknown): Promise<void> {
    await this.write(`${JSON.stringify(value)}\n`)
  }

  async write(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(text, 'utf8', (error) => { if (error) reject(error); else resolve() })
    })
  }

  next(): Promise<unknown> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift())
    if (this.ended) return Promise.reject(new Error(`PowerShell exited without another message: ${this.stderr}`))
    if (this.pending !== undefined) return Promise.reject(new Error('The native fixture permits one pending message read'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined
        reject(new Error(`Timed out waiting for native PowerShell: ${this.stderr}`))
      }, 30_000)
      this.pending = { resolve, reject, timer }
    })
  }

  async success(): Promise<void> {
    const result = await this.exited
    expect(this.failure, this.failure?.message).toBeUndefined()
    expect(this.stderr).toBe('')
    expect(result).toEqual({ code: 0, signal: null })
  }

  private rejectPending(error: Error): void {
    if (this.pending === undefined) return
    const pending = this.pending
    this.pending = undefined
    clearTimeout(pending.timer)
    pending.reject(error)
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    if (!this.ended) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([this.exited, new Promise((resolve) => { timer = setTimeout(resolve, 500) })])
      } finally { if (timer !== undefined) clearTimeout(timer) }
    }
    if (!this.ended && this.child.pid !== undefined) {
      const pid = this.child.pid
      await new Promise<void>((resolve, reject) => {
        execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error) => {
          if (error && !this.ended) reject(new Error(`Could not stop owned PowerShell process ${pid}`, { cause: error }))
          else resolve()
        })
      })
    }
    await this.exited
  }
}

describe.skipIf(!windows)('Windows native MCP named pipes', () => {
  const children = new Set<NativeChild>()

  function child(args: readonly string[]): NativeChild {
    const result = new NativeChild(['-NoLogo', '-NoProfile', '-NonInteractive', ...args])
    children.add(result)
    return result
  }

  function fixtureChild(mode: 'client' | 'security' | 'occupy' | 'hold'): NativeChild {
    return child(['-ExecutionPolicy', 'Bypass', '-File', fixture, '-Mode', mode])
  }

  async function relay(clientPid: number, pipeName: string): Promise<NativeChild> {
    const relayProcess = child(['-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64')])
    await relayProcess.write(`${Buffer.from(relayScript, 'utf8').toString('base64')}\n`)
    await relayProcess.send({
      type: 'configure', pipeName, hostPid: process.pid, clientPid,
      maxRequestBytes: 8192, maxResponseBytes: 16_384, connectTimeoutMs: 30_000, requestTimeoutMs: 30_000,
    })
    return relayProcess
  }

  async function ready(relayProcess: NativeChild, pipeName: string): Promise<void> {
    expect(await relayProcess.next()).toEqual({ type: 'ready', pipeName, relayPid: relayProcess.pid })
  }

  beforeAll(() => {
    const probe = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    expect(probe.error, probe.error?.message).toBeUndefined()
    expect(probe.status, probe.stderr).toBe(0)
    expect(probe.stdout.trim()).toMatch(/^5\.1\./)
  })

  afterEach(async () => {
    const results = await Promise.allSettled([...children].map(async (owned) => { await owned.close() }))
    children.clear()
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }, 30_000)

  it('round-trips JSON with an independent verified client, closes handles, and exposes the actual restrictive ACL and Low label', async () => {
    const pipeName = `dsh-mcp-${randomUUID()}`
    const client = fixtureChild('client')
    const host = await relay(client.pid, pipeName)
    await ready(host, pipeName)
    await client.send({ commonSource, pipeName, relayPid: host.pid })
    const envelope = object(await host.next())
    expect(envelope.type).toBe('request')
    const request = object(envelope.request)
    expect(request).toMatchObject({ method: 'servers', params: {} })
    expect(request.id).toMatch(/^[a-f0-9]{32}$/)
    const value = { servers: [{ name: '中文😀', toolLoading: 'search', toolCount: 1 }] }
    await host.send({ type: 'response', response: { id: request.id, ok: true, value } })
    expect(await client.next()).toEqual({ type: 'client-result', pid: client.pid, value })
    await client.success()
    await host.success()
    expect(host.records.map(value => object(value).type)).toEqual(['ready', 'request'])

    // Reusing the exact name after both processes exit also detects a leaked pipe handle.
    const inspection = fixtureChild('security')
    await inspection.send({ commonSource, pipeName })
    const security = object(await inspection.next())
    expect(security.type).toBe('security')
    expect(security.protectedDacl).toBe(true)
    const dacl = security.dacl
    if (!Array.isArray(dacl)) throw new Error('GetSecurityInfo did not return a DACL')
    expect(dacl).toHaveLength(1)
    const entry = object(dacl[0])
    expect(entry).toMatchObject({ type: 0, mask: 0x00120083 })
    expect(entry.sid).toMatch(/^S-1-5-5-\d+-\d+$/)
    expect(security.sacl).toEqual([{ type: 17, mask: 1, sid: 'S-1-16-4096' }])
    await inspection.success()
  }, 90_000)

  it('rejects an OS client PID different from the process bound by the Host', async () => {
    const expected = fixtureChild('hold')
    expect(await expected.next()).toEqual({ type: 'holding', pid: expected.pid })
    const rogue = fixtureChild('client')
    const pipeName = `dsh-mcp-${randomUUID()}`
    const host = await relay(expected.pid, pipeName)
    await ready(host, pipeName)
    await rogue.send({ commonSource, pipeName, relayPid: host.pid })
    const refused = object(await host.next())
    expect(refused.type).toBe('fatal')
    expect(object(refused.error).code).toBe('MCP_PWSH_PEER_MISMATCH')
    expect(object(await rogue.next()).type).toBe('failure')
    expect((await rogue.exited).code).toBe(1)
    await host.success()
    expect(host.records.some(value => object(value).type === 'request')).toBe(false)
  }, 90_000)

  it('rejects a server PID that differs from the actual relay before issuing any MCP request', async () => {
    const client = fixtureChild('client')
    const pipeName = `dsh-mcp-${randomUUID()}`
    const host = await relay(client.pid, pipeName)
    await ready(host, pipeName)
    await client.send({ commonSource, pipeName, relayPid: process.pid })
    const refused = object(await client.next())
    expect(refused.type).toBe('failure')
    expect(refused.code).toBe('MCP_PWSH_PEER_MISMATCH')
    expect((await client.exited).code).toBe(1)
    await host.success()
    expect(host.records.some(value => object(value).type === 'request')).toBe(false)
  }, 90_000)

  it('refuses a pipe name already occupied by another process instead of joining it', async () => {
    const pipeName = `dsh-mcp-${randomUUID()}`
    const occupying = fixtureChild('occupy')
    await occupying.send({ commonSource, pipeName })
    expect(await occupying.next()).toEqual({ type: 'occupied', pid: occupying.pid })
    const expected = fixtureChild('hold')
    expect(await expected.next()).toEqual({ type: 'holding', pid: expected.pid })
    const host = await relay(expected.pid, pipeName)
    const refused = object(await host.next())
    expect(refused.type).toBe('fatal')
    expect(object(refused.error).code).toBe('MCP_PWSH_PIPE_FAILED')
    expect(object(refused.error).message).toContain('CreateNamedPipeW')
    await host.success()
    expect(host.records.some(value => object(value).type === 'ready')).toBe(false)
  }, 90_000)
})
