/** Instance-owned, bounded immutable text retained between verified local reads. */

import type { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'

/** Validated retention limits for one filesystem provider. */
export interface ReadCacheLimits {
  /** Maximum retained text cost, charging two bytes per UTF-16 code unit. */
  maxBytes: number
  /** Maximum raw file size eligible for retention. */
  maxFileBytes: number
  /** Maximum entries, including empty files. */
  maxEntries: number
}

interface Entry {
  version: FsVersion
  text: string
  bytes: number
}

/** Retains immutable text only; callers verify an opened file before every lookup. */
export class ReadTextCache {
  private readonly entries = new Map<FsTargetKey, Entry>()
  private retainedBytes = 0
  private epoch: symbol | undefined = Symbol()

  constructor(readonly limits: ReadCacheLimits) {}

  /** Capture the admission generation before asynchronous I/O; disposal returns undefined. */
  get generation(): symbol | undefined { return this.epoch }

  /**
   * Find text verified against the current opened-file version and refresh its LRU position.
   * @param key - canonical local target identity.
   * @param version - fresh metadata from the opened file.
   * @returns retained text, or undefined when absent or changed.
   */
  get(key: FsTargetKey, version: FsVersion): string | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.remove(key)
    if (entry.version !== version) return undefined
    this.entries.set(key, entry)
    this.retainedBytes += entry.bytes
    return entry.text
  }

  /**
   * Admit stable decoded text only if no mutation or disposal overlapped the read.
   * @param key - canonical local target identity.
   * @param version - unchanged pre/post-read metadata from one opened file.
   * @param text - validated immutable text; no caller-owned byte storage is retained.
   * @param generation - generation captured before the read.
   */
  put(key: FsTargetKey, version: FsVersion, text: string, generation: symbol | undefined): void {
    if (generation === undefined || generation !== this.epoch) return
    const bytes = text.length * 2
    if (bytes > this.limits.maxBytes) return
    this.remove(key)
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < this.limits.maxEntries && this.retainedBytes + bytes <= this.limits.maxBytes) break
      this.remove(oldest)
    }
    this.entries.set(key, { version, text, bytes })
    this.retainedBytes += bytes
  }

  /**
   * Evict mutation targets and prevent earlier reads from repopulating the cache.
   * @param keys - every target involved in the mutation, including both move paths.
   */
  invalidate(keys: readonly FsTargetKey[]): void {
    if (this.epoch !== undefined) this.epoch = Symbol()
    for (const key of keys) this.remove(key)
  }

  /** Release retained text and permanently disable admission from outstanding reads. */
  dispose(): void {
    this.epoch = undefined
    this.entries.clear()
    this.retainedBytes = 0
  }

  private remove(key: FsTargetKey): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    this.entries.delete(key)
    this.retainedBytes -= entry.bytes
  }
}
