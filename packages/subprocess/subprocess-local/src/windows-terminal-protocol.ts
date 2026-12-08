/** Bounded private messages between the host and the Job-contained ConPTY relay. */

import { Buffer } from 'node:buffer'
import type { SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'

/** Private runner selector; this process is itself a child of the ordinary Job runner. */
export const WINDOWS_TERMINAL_SELECTION = 'windows-terminal' as const
/** The relay consumes this target description before starting node-pty. */
export const WINDOWS_TERMINAL_REQUEST = 'DSH_WINDOWS_TERMINAL_REQUEST' as const
/** Maximum complete UTF-8 JSON frame, including its terminating newline. */
export const TERMINAL_FRAME_BYTES = 256 * 1024
/** Native output is split into bounded binary chunks before base64 encoding. */
export const TERMINAL_DATA_BYTES = 32 * 1024

/** Target-only environment and terminal dimensions received by the private relay. */
export interface WindowsTerminalRequest {
  env: Record<string, string>
  rows: number
  cols: number
  terminalType: string
}

/** Host-to-relay controls; arbitrary terminal bytes stay inside a JSON string. */
export type WindowsTerminalControl =
  | { type: 'write'; data: string }
  | { type: 'resize'; rows: number; cols: number }

/** Relay-to-host events never contain raw process handles. */
export type WindowsTerminalEvent =
  | { type: 'ready'; pid: number }
  | { type: 'data'; base64: string }
  | { type: 'exit'; outcome: SubprocessOutcome }
  | { type: 'error'; message: string }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))
}

function positive(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum
}

/**
 * Parse a complete target description supplied by the host, without inheriting relay controls.
 * @param text - private environment value removed by the relay before target creation.
 * @returns the validated terminal request.
 */
export function parseWindowsTerminalRequest(text: string | undefined): WindowsTerminalRequest {
  if (text === undefined || Buffer.byteLength(text) > TERMINAL_FRAME_BYTES) throw new Error('Windows terminal request is missing or oversized')
  const value: unknown = JSON.parse(text)
  if (!object(value) || !keys(value, ['env', 'rows', 'cols', 'terminalType'])
    || !object(value.env) || !Object.values(value.env).every(entry => typeof entry === 'string')
    || !positive(value.rows, 32767) || !positive(value.cols, 32767)
    || typeof value.terminalType !== 'string' || value.terminalType.length === 0) {
    throw new Error('Windows terminal request is malformed')
  }
  return { env: value.env as Record<string, string>, rows: value.rows, cols: value.cols, terminalType: value.terminalType }
}

/**
 * Validate one control before invoking a native terminal operation.
 * @param value - decoded private input frame.
 * @returns the permitted write or resize operation.
 */
export function parseWindowsTerminalControl(value: unknown): WindowsTerminalControl {
  if (object(value)) {
    if (value.type === 'write' && keys(value, ['type', 'data']) && typeof value.data === 'string') return { type: 'write', data: value.data }
    if (value.type === 'resize' && keys(value, ['type', 'rows', 'cols']) && positive(value.rows, 32767) && positive(value.cols, 32767)) {
      return { type: 'resize', rows: value.rows, cols: value.cols }
    }
  }
  throw new Error('Windows terminal control is malformed')
}

/**
 * Validate one relay event before exposing its content to the terminal consumer.
 * @param value - decoded private output frame.
 * @returns the permitted lifecycle or output event.
 */
export function parseWindowsTerminalEvent(value: unknown): WindowsTerminalEvent {
  if (object(value)) {
    if (value.type === 'ready' && keys(value, ['type', 'pid']) && positive(value.pid, 0xffffffff)) return { type: 'ready', pid: value.pid }
    if (value.type === 'data' && keys(value, ['type', 'base64']) && typeof value.base64 === 'string'
      && value.base64.length <= Math.ceil(TERMINAL_DATA_BYTES / 3) * 4
      && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.base64)) {
      return { type: 'data', base64: value.base64 }
    }
    if (value.type === 'error' && keys(value, ['type', 'message']) && typeof value.message === 'string') return { type: 'error', message: value.message }
    if (value.type === 'exit' && keys(value, ['type', 'outcome']) && object(value.outcome)
      && keys(value.outcome, ['exitCode', 'signal']) && value.outcome.signal === null
      && typeof value.outcome.exitCode === 'number' && Number.isSafeInteger(value.outcome.exitCode)
      && value.outcome.exitCode >= 0 && value.outcome.exitCode <= 0xffffffff) {
      return { type: 'exit', outcome: { exitCode: value.outcome.exitCode, signal: null } }
    }
  }
  throw new Error('Windows terminal event is malformed')
}

/**
 * Serialize a complete control or event inside the private frame budget.
 * @param value - trusted event or control to send.
 * @returns newline-terminated JSON.
 */
export function terminalFrame(value: WindowsTerminalControl | WindowsTerminalEvent): string {
  const frame = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(frame) > TERMINAL_FRAME_BYTES) throw new Error('Windows terminal frame exceeds its byte limit')
  return frame
}

/** Strict incremental UTF-8 JSONL reader with a complete-frame byte limit. */
export class WindowsTerminalFrames {
  private pending = Buffer.alloc(0)
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })

  /**
   * Consume bytes, invoking the callback only for complete validated JSON frames.
   * @param chunk - bytes read from the private pipe.
   * @param accept - synchronous recipient for each decoded frame.
   */
  push(chunk: Buffer, accept: (value: unknown) => void): void {
    let start = 0
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== 10) continue
      const suffix = chunk.subarray(start, index)
      if (this.pending.length + suffix.length + 1 > TERMINAL_FRAME_BYTES) throw new Error('Windows terminal frame exceeds its byte limit')
      const bytes = this.pending.length === 0 ? suffix : Buffer.concat([this.pending, suffix])
      this.pending = Buffer.alloc(0)
      accept(JSON.parse(this.decoder.decode(bytes)))
      start = index + 1
    }
    const rest = chunk.subarray(start)
    if (this.pending.length + rest.length + 1 > TERMINAL_FRAME_BYTES) throw new Error('Windows terminal frame exceeds its byte limit')
    if (rest.length > 0) this.pending = Buffer.concat([this.pending, rest])
  }

  /** Reject a transport ending in the middle of a frame. */
  end(): void {
    if (this.pending.length !== 0) throw new Error('Windows terminal pipe ended with an incomplete frame')
  }
}
