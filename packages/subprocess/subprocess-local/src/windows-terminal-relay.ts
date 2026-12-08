/** Private node-pty relay, started only after the ordinary native runner assigned its Job. */

import { Buffer } from 'node:buffer'
import type { Readable, Writable } from 'node:stream'
import type * as NodePty from 'node-pty'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import {
  parseWindowsTerminalControl,
  parseWindowsTerminalRequest,
  TERMINAL_DATA_BYTES,
  terminalFrame,
  WINDOWS_TERMINAL_REQUEST,
  WindowsTerminalFrames,
} from './windows-terminal-protocol.ts'
import type { WindowsTerminalEvent } from './windows-terminal-protocol.ts'

const nodePty = createLazyRequire<typeof NodePty>('node-pty', import.meta.url)

/** Private process streams and lifecycle used by the relay. */
export interface WindowsTerminalRelayHost {
  env: NodeJS.ProcessEnv
  stdin: Readable
  stdout: Writable
  exitCode?: string | number | null | undefined
  cwd(): string
}

/**
 * Forward a terminal over bounded JSONL pipes; target output cannot forge lifecycle frames.
 * @param argv - literal shell executable and arguments received from the Job runner.
 * @param host - private process streams and environment.
 * @param pty - native PTY binding, injected by portable protocol tests.
 */
export async function runWindowsTerminalRelay(
  argv: readonly string[],
  host: WindowsTerminalRelayHost = process,
  pty: Pick<typeof NodePty, 'spawn'> = nodePty(),
): Promise<void> {
  const payload = host.env[WINDOWS_TERMINAL_REQUEST]
  Reflect.deleteProperty(host.env, WINDOWS_TERMINAL_REQUEST)
  const request = parseWindowsTerminalRequest(payload)
  const executable = argv[0]
  if (executable === undefined || executable.length === 0) throw new Error('Windows terminal target is missing')
  const terminal = pty.spawn(executable, [...argv.slice(1)], {
    cwd: host.cwd(), env: request.env,
    rows: request.rows, cols: request.cols, name: request.terminalType,
    useConptyDll: true,
  })
  const completion = Promise.withResolvers<void>()
  const frames = new WindowsTerminalFrames()
  let settled = false
  let paused = false
  let ready = false
  let readiness: NodeJS.Timeout | undefined

  const send = (value: WindowsTerminalEvent): void => {
    if (!host.stdout.write(terminalFrame(value)) && !paused) {
      paused = true
      terminal.pause()
    }
  }
  const resume = (): void => {
    if (!paused || settled) return
    paused = false
    terminal.resume()
  }
  const fail = (error: unknown): void => {
    if (settled) return
    settled = true
    host.exitCode = 127
    try { send({ type: 'error', message: String(error).slice(0, 4096) }) }
    catch (_brokenOutput) { /* The outer Job owner observes the relay failure. */ }
    try { terminal.kill() }
    catch (_nativeCleanupFailed) { /* The parent receives failure and terminates the complete Job. */ }
    completion.resolve()
  }
  const publishReady = (): boolean => {
    if (ready) return true
    // node-pty 1.2 connects ConPTY's output worker asynchronously; pid is 0
    // until that connection publishes the actual shell process identity.
    if (terminal.pid === 0) return false
    if (!Number.isSafeInteger(terminal.pid) || terminal.pid < 1 || terminal.pid > 0xffffffff) {
      throw new Error('Windows terminal returned an invalid process identity')
    }
    send({ type: 'ready', pid: terminal.pid })
    ready = true
    if (readiness !== undefined) { clearInterval(readiness); readiness = undefined }
    return true
  }
  const data = terminal.onData((text) => {
    if (settled) return
    try {
      // The binding updates pid before exposing its first output event. A
      // violated ordering cannot be presented as a valid allocated terminal.
      if (!publishReady()) throw new Error('Windows terminal produced output before publishing its process identity')
      const bytes = Buffer.from(text, 'utf8')
      for (let offset = 0; offset < bytes.length; offset += TERMINAL_DATA_BYTES) {
        send({ type: 'data', base64: bytes.subarray(offset, offset + TERMINAL_DATA_BYTES).toString('base64') })
      }
    } catch (error) { fail(error) }
  })
  const exit = terminal.onExit(({ exitCode }) => {
    if (settled) return
    try {
      if (!publishReady()) throw new Error(`Windows terminal startup failed before a shell identity was published (exit ${exitCode})`)
      send({ type: 'exit', outcome: { exitCode, signal: null } })
      settled = true
      host.exitCode = 0
      completion.resolve()
    } catch (error) { fail(error) }
  })
  const input = (chunk: Buffer): void => {
    if (settled) return
    try {
      frames.push(chunk, (value) => {
        const command = parseWindowsTerminalControl(value)
        if (command.type === 'write') terminal.write(command.data)
        else terminal.resize(command.cols, command.rows)
      })
    } catch (error) { fail(error) }
  }
  const inputEnd = (): void => {
    if (settled) return
    try { frames.end() }
    catch (error) { fail(error); return }
    fail(new Error('Windows terminal controller closed its input'))
  }
  host.stdout.on('drain', resume)
  host.stdout.on('error', fail)
  host.stdin.on('data', input)
  host.stdin.on('end', inputEnd)
  host.stdin.on('error', fail)
  readiness = setInterval(() => {
    if (settled || ready) return
    try { publishReady() }
    catch (error) { fail(error) }
  }, 10)
  try {
    try { publishReady() }
    catch (error) { fail(error) }
    await completion.promise
  } finally {
    clearInterval(readiness)
    host.stdin.off('data', input)
    host.stdin.off('end', inputEnd)
    host.stdin.off('error', fail)
    host.stdout.off('drain', resume)
    host.stdout.off('error', fail)
    data.dispose()
    exit.dispose()
    host.stdin.pause()
  }
}
