/** Backpressured local spill collection with one bounded pending write. @module */

import { randomBytes } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import type { SubprocessOutputRead } from '@deepseek-ai/dsh-subprocess'
import type { SpillOptions } from './output.ts'
import { OutputTail } from './output-tail.ts'

/** Collects one binary stream, borrowing its input only for a bounded copy. */
export class AsyncOutputCollector {
  private readonly tail: OutputTail
  private sink: { handle: FileHandle; path: string } | undefined
  private spillPath: string | undefined
  private disabled = false
  private stopped = false
  private reported = false
  private pending: Promise<void> | undefined
  private ending: Promise<void> | undefined

  /**
   * @param stream - exclusively owned collect-mode binary input.
   * @param maxBytes - retained tail cap.
   * @param label - stream label in the spill name and diagnostics.
   * @param spill - full-stream cap, directory, and failure reporter.
   * @param bufferBytes - maximum bytes pulled and written in one asynchronous step.
   */
  constructor(
    private readonly stream: Readable,
    private readonly maxBytes: number,
    private readonly label: string,
    private readonly spill: SpillOptions,
    private readonly bufferBytes: number,
  ) {
    this.tail = new OutputTail(maxBytes, true)
    stream.on('readable', this.onReadable)
  }

  private readonly onReadable = (): void => {
    if (this.stopped || this.pending !== undefined) return
    const pending = this.consume()
    this.pending = pending
    void pending.then(() => {
      this.pending = undefined
      if (!this.stopped) {
        // EOF may have arrived while the pump was pending, with no bytes left
        // to trigger another read. Clear pending before advancing that EOF.
        this.stream.read(0)
        if (this.stream.readableLength > 0) this.onReadable()
      }
    }, () => {
      this.stopped = true
      this.disabled = true
      this.stream.off('readable', this.onReadable)
      this.stream.destroy()
    })
  }

  private async consume(): Promise<void> {
    while (!this.stopped && this.stream.readableLength > 0) {
      const size = Math.min(this.bufferBytes, this.stream.readableLength)
      // read(size) can return a view into an upstream allocation larger than
      // size. Only the bounded copy survives the filesystem await.
      const chunk = Buffer.from(this.stream.read(size) as Buffer)
      await this.append(chunk)
      this.tail.pushOwned(chunk)
    }
  }

  private async write(handle: FileHandle, bytes: Buffer): Promise<void> {
    for (let offset = 0; offset < bytes.length && !this.disabled; offset += this.bufferBytes) {
      await handle.writeFile(bytes.subarray(offset, offset + this.bufferBytes))
    }
  }

  private async append(chunk: Buffer): Promise<void> {
    if (this.disabled) return
    if (this.tail.totalBytes + chunk.length > this.spill.maxBytes) {
      this.disabled = true
      await this.discard()
      return
    }
    if (this.sink === undefined && this.tail.byteLength + chunk.length <= this.maxBytes) return
    try {
      if (this.sink === undefined) {
        const path = join(this.spill.dir, `dsh-subprocess-${process.pid}-${randomBytes(12).toString('hex')}-${this.label}.log`)
        const handle = await open(path, 'wx', 0o600)
        this.sink = { handle, path }
        // The retained prefix cannot change while this stream's single pump
        // awaits its write; no second full-prefix allocation is needed.
        for (const prior of this.tail.buffers()) await this.write(handle, prior)
      }
      await this.write(this.sink.handle, chunk)
    } catch (error: unknown) {
      this.disabled = true
      await this.discard({ error })
    }
  }

  private report(error: unknown): void {
    if (this.reported) return
    this.reported = true
    try {
      this.spill.onFailure(error, this.label)
    } catch (reporterFailure: unknown) {
      process.stderr.write(`dsh-subprocess-local: spill failure reporter threw: ${String(reporterFailure)}\n`)
    }
  }

  private async discard(primaryFailure?: { error: unknown }): Promise<void> {
    const sink = this.sink
    this.sink = undefined
    let failure = primaryFailure
    if (sink !== undefined) {
      try {
        await sink.handle.close()
      } catch (error: unknown) {
        failure ??= { error }
      }
      try {
        await unlink(sink.path)
      } catch (_spillUnlinkFailed) {
        // The unadvertised residue is bounded by the configured spill cap.
      }
    }
    if (failure !== undefined) this.report(failure.error)
  }

  /**
   * Read retained bytes synchronously; a recovery path appears only after seal.
   * @param fromByte - whole-stream byte coordinate.
   * @returns retained text, cursor, loss marker, and a completed spill path when available.
   */
  readFrom(fromByte: number): SubprocessOutputRead {
    return { ...this.tail.readFrom(fromByte), ...this.spillPath === undefined ? {} : { spillPath: this.spillPath } }
  }

  /**
   * Stop accepting input and join all owned writes and close operations.
   * @param complete - whether the input reached EOF rather than a forced cutoff or failure.
   * @returns one shared completion; filesystem failures retain the tail and withdraw the path.
   */
  seal(complete: boolean): Promise<void> {
    if (this.ending !== undefined) return this.ending
    this.stopped = true
    this.disabled ||= !complete
    this.stream.off('readable', this.onReadable)
    this.ending = this.finish()
    return this.ending
  }

  private async finish(): Promise<void> {
    try {
      await this.pending
      if (this.disabled) {
        await this.discard()
        return
      }
      const sink = this.sink
      if (sink === undefined) return
      try {
        await sink.handle.close()
      } catch (error: unknown) {
        this.report(error)
        this.disabled = true
        await this.discard()
        return
      }
      this.sink = undefined
      this.spillPath = sink.path
    } catch (error: unknown) {
      this.disabled = true
      await this.discard()
      throw error
    }
  }
}
