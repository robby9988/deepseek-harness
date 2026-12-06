/** Byte-coordinate tail retention shared by the local output collectors. @module */

/** Bounded raw bytes with non-consuming reads in whole-stream coordinates. */
export class OutputTail {
  private chunks: Buffer[] = []
  private bytes = 0
  private total = 0
  private dropped = false

  /**
   * @param maxBytes - retained tail limit.
   * @param copy - copy retained bytes so a small tail does not retain a larger input allocation.
   */
  constructor(private readonly maxBytes: number, private readonly copy: boolean) {}

  /** Number of bytes retained in memory. */
  get byteLength(): number { return this.bytes }

  /** Number of bytes observed before tail truncation. */
  get totalBytes(): number { return this.total }

  /** Whether the retained bytes omit an earlier prefix. */
  get truncated(): boolean { return this.dropped }

  /**
   * Append bytes and retain the exact trailing window.
   * @param chunk - the next bytes in stream order.
   */
  push(chunk: Buffer): void {
    this.pushChunk(chunk, this.copy)
  }

  /**
   * Transfer an exclusively owned buffer without copying its complete bytes.
   * The caller must stop using or mutating the buffer after this call. Copied
   * retention still copies a trimmed fragment to release its larger allocation.
   * @param chunk - the next independently owned bytes in stream order.
   */
  pushOwned(chunk: Buffer): void {
    this.pushChunk(chunk, false)
  }

  private pushChunk(chunk: Buffer, copyInput: boolean): void {
    this.total += chunk.length
    if (this.copy && chunk.length >= this.maxBytes) {
      this.dropped ||= this.bytes + chunk.length > this.maxBytes
      this.chunks = [copyInput || chunk.length > this.maxBytes
        ? Buffer.from(chunk.subarray(chunk.length - this.maxBytes))
        : chunk]
      this.bytes = this.maxBytes
      return
    }
    this.chunks.push(copyInput ? Buffer.from(chunk) : chunk)
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes) {
      const head = this.chunks[0] as Buffer
      const excess = this.bytes - this.maxBytes
      if (head.length <= excess) {
        this.chunks.shift()
        this.bytes -= head.length
      } else {
        const retained = head.subarray(excess)
        this.chunks[0] = this.copy ? Buffer.from(retained) : retained
        this.bytes -= excess
      }
      this.dropped = true
    }
  }

  /**
   * Borrow retained buffers until the next push; callers must not mutate them.
   * @returns the retained buffers in stream order.
   */
  buffers(): readonly Buffer[] { return this.chunks }

  /**
   * Read the retained suffix without consuming another reader's position.
   * @param fromByte - whole-stream byte offset.
   * @returns decoded text, next offset, and whether the requested prefix was lost.
   */
  readFrom(fromByte: number): { text: string; nextOffset: number; lossy: boolean } {
    const windowStart = this.total - this.bytes
    const buffer = Buffer.concat(this.chunks)
    const lossy = fromByte < windowStart
    const slice = lossy ? buffer : buffer.subarray(fromByte - windowStart)
    return { text: slice.toString('utf8'), nextOffset: this.total, lossy }
  }

  /**
   * Copy the retained bytes and their position in the complete stream.
   * @returns independent tail bytes and total byte count.
   */
  snapshot(): { bytes: Buffer; totalBytes: number } {
    return { bytes: Buffer.concat(this.chunks), totalBytes: this.total }
  }
}
