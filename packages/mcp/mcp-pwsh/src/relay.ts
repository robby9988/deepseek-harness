/** Managed Windows pipe relay; only fixed protocol data crosses its stdio. @module */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { GatewayResponse } from './protocol.ts'
import { McpPwshTransportError } from './error.ts'
import { relayScript } from './scripts/relay.ts'

/** Explicit launch and wire limits for one terminal-owned relay. */
export interface RelayOptions {
  readonly executable: string
  readonly cwd: string
  readonly clientPid: number
  readonly maxRequestBytes: number
  readonly maxResponseBytes: number
  readonly connectTimeoutMs: number
  readonly requestTimeoutMs: number
  readonly graceMs: number
  readonly signal: AbortSignal
  /**
   * Dispatch with the Host's current command lease; never derive identity from input.
   * @param request - decoded, untrusted JSON from the bound terminal process.
   * @returns one complete gateway response.
   */
  request(request: unknown): Promise<GatewayResponse>
}

/** One ready relay, retained only while its exact PowerShell process lives. */
export interface McpPwshRelay {
  readonly pipeName: string
  readonly relayPid: number
  /** Aborts on transport failure or requested closure. */
  readonly signal: AbortSignal
  /**
   * Terminate and await the managed process range and outstanding handler.
   * @returns completion after quiescence.
   */
  close(): Promise<void>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Decode strict UTF-8 NDJSON with a byte limit including the LF delimiter.
 * @param maxBytes - maximum complete line size.
 * @param receive - synchronous handoff; its owner bounds outstanding work.
 * @returns an incremental decoder that rejects oversized, incomplete, or malformed frames.
 */
export function relayFrames(maxBytes: number, receive: (value: unknown) => void): {
  push(chunk: Uint8Array): void
  finish(): void
} {
  const pending = Buffer.allocUnsafe(maxBytes)
  let length = 0
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  return {
    push(chunk) {
      let from = 0
      while (from < chunk.byteLength) {
        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        const end = bytes.indexOf(10, from)
        const tail = end < 0 ? bytes.subarray(from) : bytes.subarray(from, end)
        if (length + tail.byteLength + 1 > maxBytes) {
          throw new McpPwshTransportError('MCP pipe frame exceeds its byte limit')
        }
        tail.copy(pending, length)
        length += tail.byteLength
        if (end < 0) return
        let value: unknown
        try {
          value = JSON.parse(decoder.decode(pending.subarray(0, length)))
        } catch (cause: unknown) {
          throw new McpPwshTransportError('MCP pipe frame is not strict UTF-8 JSON', { cause })
        }
        length = 0
        receive(value)
        from = end + 1
      }
    },
    finish() {
      if (length > 0) throw new McpPwshTransportError('MCP pipe closed with an incomplete frame')
    },
  }
}

async function write(child: SubprocessHandle, value: string): Promise<void> {
  if (child.stdin === undefined || child.stdin.destroyed) throw new McpPwshTransportError('MCP relay input is closed')
  const stdin = child.stdin
  await new Promise<void>((resolve, reject) => {
    stdin.write(value, 'utf8', (error) => { if (error) reject(error); else resolve() })
  })
}

/**
 * Start one Windows relay with no MCP configuration or credentials in its process.
 * @param ctx - declared subprocess provider.
 * @param options - trusted process identity, limits, cancellation, and Host dispatcher.
 * @returns authenticated endpoint after its native listener is ready.
 */
export async function startRelay(ctx: Context, options: RelayOptions): Promise<McpPwshRelay> {
  options.signal.throwIfAborted()
  const pipeName = `dsh-mcp-${randomUUID()}`
  const lifecycle = new AbortController()
  const ready = Promise.withResolvers<number>()
  // The first stdin line is trusted source; client frames never enter this loader.
  const loader = '$i=[Console]::OpenStandardInput(); $b=New-Object IO.MemoryStream; while (($c=$i.ReadByte()) -ne 10) { if ($c -lt 0 -or $b.Length -ge 262144) { throw "Invalid relay source" }; $b.WriteByte([byte]$c) }; $s=[Text.Encoding]::ASCII.GetString($b.ToArray()); $b.Dispose(); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))))'
  const child = ctx.subprocess.spawn({
    argv: [options.executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(loader, 'utf16le').toString('base64')],
    cwd: options.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } },
    graceMs: options.graceMs,
    signal: lifecycle.signal,
  })
  let relayPid: number | undefined
  let pending: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const maxEnvelopeBytes = Math.max(options.maxRequestBytes, options.maxResponseBytes) + 256
  const fail = (cause: unknown): void => {
    const error = cause instanceof McpPwshTransportError ? cause : new McpPwshTransportError('MCP relay failed; check the tool audit before retrying an operation', { cause })
    ready.reject(error)
    lifecycle.abort(error)
  }
  child.stdin?.on('error', fail)
  // Readiness may reject before source has finished entering the child's pipe.
  void ready.promise.catch((_error: unknown) => undefined)
  const frames = relayFrames(maxEnvelopeBytes, (value) => {
    if (!record(value)) throw new McpPwshTransportError('MCP relay envelope must be an object')
    if (value.type === 'fatal') {
      if (Object.keys(value).some(key => !['type', 'error'].includes(key)) || !record(value.error)
        || Object.keys(value.error).some(key => !['name', 'code', 'message'].includes(key))
        || typeof value.error.name !== 'string' || typeof value.error.code !== 'string' || typeof value.error.message !== 'string') {
        throw new McpPwshTransportError('MCP relay sent an invalid failure response')
      }
      throw new McpPwshTransportError(`MCP relay failed (${value.error.code}): ${value.error.message}`)
    }
    if (value.type === 'ready') {
      if (relayPid !== undefined || Object.keys(value).some(key => !['type', 'relayPid', 'pipeName'].includes(key))
        || value.pipeName !== pipeName || !Number.isSafeInteger(value.relayPid) || Number(value.relayPid) <= 0) {
        throw new McpPwshTransportError('MCP relay sent an invalid readiness response')
      }
      relayPid = Number(value.relayPid)
      ready.resolve(relayPid)
      return
    }
    if (value.type !== 'request' || Object.keys(value).some(key => !['type', 'request'].includes(key))
      || relayPid === undefined || pending !== undefined || lifecycle.signal.aborted) {
      throw new McpPwshTransportError('MCP relay sent an unexpected or overlapping request')
    }
    const operation = (async () => {
      const response = await options.request(value.request)
      lifecycle.signal.throwIfAborted()
      const frame = `${JSON.stringify({ type: 'response', response })}\n`
      if (Buffer.byteLength(frame) > maxEnvelopeBytes) throw new McpPwshTransportError('MCP relay response exceeds its byte limit')
      await write(child, frame)
    })()
    pending = operation
    void operation.then(
      () => { pending = undefined },
      (cause: unknown) => { pending = undefined; fail(cause) },
    )
  })
  const stdout = child.stdout
  if (stdout === undefined) fail(new McpPwshTransportError('MCP relay has no stdout pipe'))
  const reader = (async () => {
    if (stdout === undefined) return
    for await (const chunk of stdout) {
      if (!(chunk instanceof Uint8Array)) throw new McpPwshTransportError('MCP relay stdout is not a byte stream')
      frames.push(chunk)
    }
    frames.finish()
    if (!lifecycle.signal.aborted) throw new McpPwshTransportError('MCP relay closed its response stream')
  })()
  void reader.catch(fail)
  const exit = child.done.then(
    () => { if (!lifecycle.signal.aborted) fail(new McpPwshTransportError('MCP relay exited; check the tool audit before retrying an operation')) },
    fail,
  )
  const close = (): Promise<void> => {
    closing ??= (async () => {
      lifecycle.abort(new McpPwshTransportError('MCP relay closed'))
      child.terminate()
      await Promise.allSettled([reader, exit, ...(pending === undefined ? [] : [pending])])
      await child.waitForExit()
      child.stdin?.off('error', fail)
    })()
    return closing
  }
  const abortSetup = (): void => { fail(options.signal.reason) }
  options.signal.addEventListener('abort', abortSetup, { once: true })
  try {
    await write(child, `${Buffer.from(relayScript, 'utf8').toString('base64')}\n`)
    await write(child, `${JSON.stringify({
      type: 'configure', pipeName, hostPid: process.pid, clientPid: options.clientPid,
      maxRequestBytes: options.maxRequestBytes, maxResponseBytes: options.maxResponseBytes,
      connectTimeoutMs: options.connectTimeoutMs, requestTimeoutMs: options.requestTimeoutMs,
    })}\n`)
    const pid = await ready.promise
    options.signal.throwIfAborted()
    lifecycle.signal.throwIfAborted()
    return { pipeName, relayPid: pid, signal: lifecycle.signal, close }
  } catch (error: unknown) {
    await close()
    throw error
  } finally {
    options.signal.removeEventListener('abort', abortSetup)
  }
}
