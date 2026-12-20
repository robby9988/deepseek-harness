import { createRequire } from 'node:module'
import type { LibraryHandle } from 'koffi'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { createWindowsProcessInspector } from '../src/windows-inspector.ts'

// Match the observer's CommonJS dependency face; Koffi's ESM default is a separate object.
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']
const nativeAlloc = koffi.alloc
const nativeFree = koffi.free
const nativeLoad = koffi.load
const nativeEncode = koffi.encode
const nativeDecode = koffi.decode
const snapshotHandle = 100n
const processHandle = 101n
const identity = { pid: 10, started: '2:1' }

const kernel32 = {
  CreateToolhelp32Snapshot: vi.fn(() => snapshotHandle),
  Process32FirstW: vi.fn((_snapshot: bigint, entry: bigint) => {
    koffi.encode(entry, 'PROCESSENTRY32W', {
      dwSize: koffi.sizeof('PROCESSENTRY32W'),
      cntUsage: 0,
      th32ProcessID: identity.pid,
      th32DefaultHeapID: null,
      th32ModuleID: 0,
      cCntThreads: 1,
      th32ParentProcessID: 0,
      pcPriClassBase: 0,
      dwFlags: 0,
      szExeFile: 'fixture.exe',
    })
    return 1
  }),
  Process32NextW: vi.fn(() => 0),
  OpenProcess: vi.fn(() => processHandle),
  GetProcessTimes: vi.fn((_handle: bigint, creation: bigint, exit: bigint, kernel: bigint, user: bigint) => {
    for (const pointer of [creation, exit, kernel, user]) {
      koffi.encode(pointer, 'FILETIME', { dwLowDateTime: 1, dwHighDateTime: 2 })
    }
    return 1
  }),
  WaitForSingleObject: vi.fn(() => 0x102),
  CloseHandle: vi.fn(() => 1),
}

interface NativeInspectionFixture {
  inspector: ReturnType<typeof createWindowsProcessInspector>
  retained: Map<bigint, number>
  alloc: MockInstance<typeof koffi.alloc>
  free: MockInstance<typeof koffi.free>
}

/** Run the production observer with real native memory and a stubbed Win32 library. */
function withNativeInspection(
  run: (fixture: NativeInspectionFixture) => void,
  failAllocation?: number,
): void {
  for (const call of Object.values(kernel32)) call.mockReset()
  const retained = new Map<bigint, number>()
  let allocationAttempts = 0
  try {
    const alloc = vi.spyOn(koffi, 'alloc').mockImplementation((type, count) => {
      allocationAttempts += 1
      if (allocationAttempts === failAllocation) throw new Error('native allocation failed')
      const pointer = nativeAlloc(type, count) as bigint
      retained.set(pointer, koffi.sizeof(type) * count)
      return pointer
    })
    const free = vi.spyOn(koffi, 'free').mockImplementation((pointer: bigint) => {
      // Reject a double free before it can reach the native allocator.
      expect(retained.has(pointer)).toBe(true)
      nativeFree(pointer)
      retained.delete(pointer)
    })
    // The observer only uses the synchronous func loader on this DLL handle.
    const library = {
      func: (_convention: string, name: keyof typeof kernel32): unknown => kernel32[name],
    } as LibraryHandle
    vi.spyOn(koffi, 'load').mockImplementation((name, options) => name === 'kernel32.dll'
      ? library
      : nativeLoad(name, options))
    run({ inspector: createWindowsProcessInspector(), retained, alloc, free })
  } finally {
    vi.restoreAllMocks()
    // A failing regression must not leak its real allocations into another case.
    for (const pointer of retained.keys()) nativeFree(pointer)
    retained.clear()
  }
}

afterEach(() => {
  expect(koffi.alloc).toBe(nativeAlloc)
  expect(koffi.free).toBe(nativeFree)
  expect(koffi.load).toBe(nativeLoad)
  expect(koffi.encode).toBe(nativeEncode)
  expect(koffi.decode).toBe(nativeDecode)
})

describe('Windows process observation native memory', () => {
  it('releases native records after each repeated tree and liveness observation', () => {
    withNativeInspection(({ inspector, retained, alloc, free }) => {
      for (let iteration = 0; iteration < 10; iteration += 1) {
        expect(inspector.snapshot().tree(identity.pid)).toEqual([identity])
        expect(inspector.isAlive(identity)).toBe(true)
        expect([...retained.values()]).toEqual([])
      }
      expect(alloc).toHaveBeenCalledTimes(90)
      expect(free).toHaveBeenCalledTimes(90)
      expect(kernel32.CloseHandle).toHaveBeenCalledTimes(30)
      expect(kernel32.CloseHandle.mock.calls).toEqual(Array.from({ length: 10 }, () => [
        [snapshotHandle], [processHandle], [processHandle],
      ]).flat())
    })
  })

  it('releases the table record and snapshot handle for an empty process table', () => {
    withNativeInspection(({ inspector, retained, alloc }) => {
      kernel32.Process32FirstW.mockReturnValueOnce(0)
      expect(inspector.snapshot().tree(identity.pid)).toEqual([])
      expect(alloc).toHaveBeenCalledOnce()
      expect([...retained.values()]).toEqual([])
      expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(snapshotHandle)
    })
  })

  it('allocates no table record for an invalid snapshot handle', () => {
    withNativeInspection(({ inspector, retained, alloc }) => {
      kernel32.CreateToolhelp32Snapshot.mockReturnValueOnce(-1n)
      expect(inspector.snapshot().tree(identity.pid)).toEqual([])
      expect(alloc).not.toHaveBeenCalled()
      expect([...retained.values()]).toEqual([])
      expect(kernel32.CloseHandle).not.toHaveBeenCalled()
    })
  })

  it('allocates no timestamps for an invalid process handle', () => {
    withNativeInspection(({ inspector, retained, alloc }) => {
      kernel32.OpenProcess.mockReturnValueOnce(0n)
      expect(inspector.isAlive(identity)).toBe(false)
      expect(alloc).not.toHaveBeenCalled()
      expect([...retained.values()]).toEqual([])
      expect(kernel32.CloseHandle).not.toHaveBeenCalled()
    })
  })

  it.each(['encode', 'first', 'next', 'decode'] as const)(
    'releases the table record and snapshot handle when enumeration %s throws',
    (operation) => {
      withNativeInspection(({ inspector, retained, alloc }) => {
        const failure = new Error(`${operation} failed`)
        const fail = (): never => { throw failure }
        const failures = {
          encode: () => vi.spyOn(koffi, 'encode').mockImplementationOnce(fail),
          first: () => kernel32.Process32FirstW.mockImplementationOnce(fail),
          next: () => kernel32.Process32NextW.mockImplementationOnce(fail),
          decode: () => vi.spyOn(koffi, 'decode').mockImplementationOnce(fail),
        }
        failures[operation]()
        expect(() => inspector.snapshot().tree(identity.pid)).toThrow(failure)
        expect(alloc).toHaveBeenCalledOnce()
        expect([...retained.values()]).toEqual([])
        expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(snapshotHandle)
      })
    },
  )

  it('closes the snapshot handle when its table-record allocation throws', () => {
    withNativeInspection(({ inspector, retained }) => {
      expect(() => inspector.snapshot().tree(identity.pid)).toThrow('native allocation failed')
      expect([...retained.values()]).toEqual([])
      expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(snapshotHandle)
    }, 1)
  })

  it.each([1, 2, 3, 4])('releases acquired timestamps when allocation %s throws', (failAllocation) => {
    withNativeInspection(({ inspector, retained, alloc }) => {
      expect(() => inspector.isAlive(identity)).toThrow('native allocation failed')
      expect(alloc).toHaveBeenCalledTimes(failAllocation)
      expect([...retained.values()]).toEqual([])
      expect(kernel32.GetProcessTimes).not.toHaveBeenCalled()
      expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(processHandle)
    }, failAllocation)
  })

  it('releases timestamps and the process handle when GetProcessTimes fails', () => {
    withNativeInspection(({ inspector, retained, alloc }) => {
      kernel32.GetProcessTimes.mockReturnValueOnce(0)
      expect(inspector.isAlive(identity)).toBe(false)
      expect(alloc).toHaveBeenCalledTimes(4)
      expect([...retained.values()]).toEqual([])
      expect(kernel32.WaitForSingleObject).not.toHaveBeenCalled()
      expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(processHandle)
    })
  })

  it.each([0, 0xFFFFFFFF])('releases timestamps for a non-running wait result %s', (wait) => {
    withNativeInspection(({ inspector, retained }) => {
      kernel32.WaitForSingleObject.mockReturnValueOnce(wait)
      expect(inspector.isAlive(identity)).toBe(false)
      expect([...retained.values()]).toEqual([])
      expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(processHandle)
    })
  })

  it.each(['times', 'decode', 'wait'] as const)(
    'releases timestamps and the process handle when the state %s operation throws',
    (operation) => {
      withNativeInspection(({ inspector, retained, alloc }) => {
        const failure = new Error(`${operation} failed`)
        const fail = (): never => { throw failure }
        const failures = {
          times: () => kernel32.GetProcessTimes.mockImplementationOnce(fail),
          decode: () => vi.spyOn(koffi, 'decode').mockImplementationOnce(fail),
          wait: () => kernel32.WaitForSingleObject.mockImplementationOnce(fail),
        }
        failures[operation]()
        expect(() => inspector.isAlive(identity)).toThrow(failure)
        expect(alloc).toHaveBeenCalledTimes(4)
        expect([...retained.values()]).toEqual([])
        expect(kernel32.CloseHandle).toHaveBeenCalledExactlyOnceWith(processHandle)
      })
    },
  )
})
