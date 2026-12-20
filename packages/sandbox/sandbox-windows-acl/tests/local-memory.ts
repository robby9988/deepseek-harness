/** Real memory backing for the existing stubbed Win32 LocalAlloc/LocalFree calls. */
import { createRequire } from 'node:module'
import { onTestFinished, vi } from 'vitest'
import type { NativePtr } from '../src/ffi.ts'

const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']

/**
 * Back stubbed local-heap calls with valid native pointers and reclaim leftovers after assertions.
 * @returns LocalAlloc/LocalFree stubs; unrelated opaque handles in older fixtures are not dereferenced.
 */
export function createLocalMemory() {
  const owned = new Set<NativePtr>()
  const release = (pointer: NativePtr): NativePtr => {
    if (owned.delete(pointer)) koffi.free(pointer)
    return 0n as NativePtr
  }
  onTestFinished(() => {
    for (const pointer of owned) release(pointer)
  })
  return {
    localAlloc: vi.fn((_flags: number, bytes: number): NativePtr => {
      const pointer = koffi.alloc('uint8', bytes) as NativePtr
      owned.add(pointer)
      return pointer
    }),
    localFree: vi.fn(release),
  }
}
