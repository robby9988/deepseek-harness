import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AclSandbox, AclWriteGrant } from '../src/index.ts'
import { findLogonSid, makeWellKnownSid } from '../src/token.ts'
import type { NativePtr, Win32Bindings } from '../src/ffi.ts'
import * as abi from '../src/win32-abi.ts'

const state = vi.hoisted(() => ({ api: undefined as Win32Bindings | undefined }))
vi.mock('../src/ffi.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ffi.ts')>()
  return {
    ...actual,
    win32: () => {
      if (state.api === undefined) throw new Error('missing native-memory fixture')
      return Promise.resolve(state.api)
    },
  }
})

// The production lazy loader uses this CommonJS object, not Koffi's separate ESM default.
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']
const nativeAlloc = koffi.alloc
const nativeFree = koffi.free
const nativeEncode = koffi.encode
const PVOID = koffi.pointer('void')

type Allocation = { domain: 'koffi' | 'local' | 'fixture'; kind: 'sid' | 'slot' | 'descriptor' | 'fixture' }

async function withMemory(run: (fixture: ReturnType<typeof createFixture>) => void | Promise<void>): Promise<void> {
  const allocations = new Map<NativePtr, Allocation>()
  try {
    const fixture = createFixture(allocations)
    state.api = fixture.api
    await run(fixture)
  } finally {
    state.api = undefined
    vi.restoreAllMocks()
    // SID ownership is asserted before this rescue. Pointer/count slots are a separate existing leak.
    for (const pointer of allocations.keys()) nativeFree(pointer)
    allocations.clear()
  }
}

function createFixture(allocations: Map<NativePtr, Allocation>) {
  const wrongAllocator: NativePtr[] = []
  const faults = { uint32Allocation: false }
  const allocate = (length: number, domain: Allocation['domain'], kind: Allocation['kind']): NativePtr => {
    const pointer = nativeAlloc('uint8', length) as NativePtr
    allocations.set(pointer, { domain, kind })
    return pointer
  }
  const writeSid = (pointer: NativePtr, subAuthority = 42): void => {
    nativeEncode(pointer, 'uint8', 1)
    nativeEncode(pointer, 1, 'uint8', 1)
    nativeEncode(pointer, 7, 'uint8', 5)
    nativeEncode(pointer, 8, 'uint32', subAuthority)
  }
  const sourceSid = allocate(12, 'fixture', 'fixture')
  writeSid(sourceSid)
  vi.spyOn(koffi, 'alloc').mockImplementation((type, count) => {
    if (faults.uint32Allocation && type === 'uint32') throw new Error('count slot allocation failed')
    const pointer = nativeAlloc(type, count) as NativePtr
    allocations.set(pointer, { domain: 'koffi', kind: type === 'uint8' ? 'sid' : 'slot' })
    return pointer
  })
  vi.spyOn(koffi, 'free').mockImplementation((pointer: NativePtr) => {
    if (allocations.get(pointer)?.domain !== 'koffi') {
      wrongAllocator.push(pointer)
      throw new Error('koffi.free received another allocator or a released pointer')
    }
    nativeFree(pointer)
    allocations.delete(pointer)
  })
  const localAlloc = vi.fn((flags: number, length: number): NativePtr => {
    expect(flags).toBe(abi.LPTR)
    return allocate(length, 'local', 'sid')
  })
  const localFree = vi.fn((pointer: NativePtr): NativePtr => {
    if (allocations.get(pointer)?.domain !== 'local') {
      // Never pass a mismatched pointer to a real allocator, including on Windows.
      wrongAllocator.push(pointer)
      return pointer
    }
    nativeFree(pointer)
    allocations.delete(pointer)
    return 0n as NativePtr
  })
  const createWellKnownSid = vi.fn((_type: number, _domain: null, sid: NativePtr, _size: NativePtr) => {
    writeSid(sid)
    return 1
  })
  const copySid = vi.fn((length: number, destination: NativePtr, source: NativePtr) => {
    for (let offset = 0; offset < length; offset += 1) {
      nativeEncode(destination, offset, 'uint8', koffi.decode(source, offset, 'uint8'))
    }
    return 1
  })
  const createRestrictedToken = vi.fn((
    _existing: NativePtr, _flags: number, _disable: number, _sids: null,
    _delete: number, _privileges: null, _count: number, _restricting: Buffer, slot: NativePtr,
  ) => { nativeEncode(slot, PVOID, 102n); return 1 })
  const api = {
    localAlloc, localFree, createWellKnownSid, copySid, createRestrictedToken,
    isValidSid: vi.fn(() => 1),
    getLengthSid: vi.fn(() => 12),
    getLastError: vi.fn(() => 87),
    formatMessageW: vi.fn(() => 0),
    openProcess: vi.fn(() => 100n as NativePtr),
    openProcessToken: vi.fn((_process: NativePtr, _access: number, slot: NativePtr) => {
      nativeEncode(slot, PVOID, 101n)
      return 1
    }),
    closeHandle: vi.fn(() => 1),
    convertStringSidToSidW: vi.fn((_sid: string, slot: NativePtr) => {
      const pointer = allocate(12, 'local', 'sid')
      writeSid(pointer)
      nativeEncode(slot, PVOID, pointer)
      return 1
    }),
    getTokenInformation: vi.fn((_token: NativePtr, cls: number, info: Buffer | null, _length: number, needed: NativePtr) => {
      if (info === null) {
        nativeEncode(needed, 'uint32', cls === abi.TokenGroups ? 24 : 8)
        return 0
      }
      if (cls === abi.TokenGroups) {
        info.writeUInt32LE(1, 0)
        info.writeBigUInt64LE(sourceSid, abi.TOKEN_GROUPS_OFFSET)
        info.writeUInt32LE(abi.SE_GROUP_LOGON_ID, abi.TOKEN_GROUPS_OFFSET + 8)
      } else {
        info.writeBigUInt64LE(200n, 0)
      }
      return 1
    }),
    setTokenInformation: vi.fn(() => 1),
    setEntriesInAclW: vi.fn((_count: number, _entries: Buffer, _old: NativePtr | null, slot: NativePtr) => {
      nativeEncode(slot, PVOID, allocate(8, 'local', 'descriptor'))
      return 0
    }),
  }
  const bindings: Partial<Win32Bindings> = api
  return {
    api: bindings as Win32Bindings, calls: api, allocations, wrongAllocator, faults,
    assertReleased(): void {
      expect(wrongAllocator).toEqual([])
      expect([...allocations.values()].filter(value => value.kind === 'sid' || value.kind === 'descriptor')).toEqual([])
    },
  }
}

afterEach(() => {
  expect(state.api).toBeUndefined()
  expect(koffi.alloc).toBe(nativeAlloc)
  expect(koffi.free).toBe(nativeFree)
  expect(koffi.encode).toBe(nativeEncode)
})

describe('SID allocator ownership', () => {
  it('pairs native SID allocations across independent grant create/dispose cycles', async () => {
    await withMemory((h) => {
      for (let iteration = 0; iteration < 3; iteration += 1) {
        const grant = AclWriteGrant.create('S-1-4-42-42', h.api)
        grant.dispose()
        h.assertReleased()
      }
      expect(h.calls.localAlloc).toHaveBeenCalledTimes(6)
      expect(h.calls.localFree).toHaveBeenCalledTimes(9)
    })
  })

  it.each([1, 2])('releases every created grant SID when well-known SID %s fails', async (failureAt) => {
    await withMemory((h) => {
      let calls = 0
      h.calls.createWellKnownSid.mockImplementation(() => ++calls === failureAt ? 0 : 1)
      expect(() => AclWriteGrant.create('S-1-4-42-42', h.api)).toThrow('CreateWellKnownSid')
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledTimes(failureAt + 1)
    })
  })

  it.each(['logon', 'well-known'] as const)('rejects a NULL LocalAlloc for the %s SID', async (kind) => {
    await withMemory((h) => {
      h.calls.localAlloc.mockReturnValueOnce(0n as NativePtr)
      const create = kind === 'logon'
        ? () => findLogonSid(h.api, 101n as NativePtr)
        : () => makeWellKnownSid(h.api, abi.WinWorldSid)
      expect(create).toThrow('LocalAlloc')
      expect(h.calls.copySid).not.toHaveBeenCalled()
      expect(h.calls.createWellKnownSid).not.toHaveBeenCalled()
      h.assertReleased()
    })
  })

  it.each(['return', 'throw'] as const)('reclaims an untransferred logon SID when CopySid fails by %s', async (kind) => {
    await withMemory((h) => {
      h.calls.getLastError.mockImplementation(() => h.calls.localFree.mock.calls.length > 0 ? 99 : 87)
      h.calls.copySid.mockImplementation(() => {
        if (kind === 'throw') throw new Error('CopySid threw')
        return 0
      })
      expect(() => findLogonSid(h.api, 101n as NativePtr)).toThrow(kind === 'throw' ? 'CopySid threw' : 'CopySid failed (Win32 87)')
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledOnce()
    })
  })

  it('reclaims an invalid well-known SID before reporting validation failure', async () => {
    await withMemory((h) => {
      h.calls.isValidSid.mockReturnValueOnce(0)
      expect(() => makeWellKnownSid(h.api, abi.WinWorldSid)).toThrow('IsValidSid')
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledOnce()
    })
  })

  it.each(['allocation', 'encoding'] as const)('reclaims a well-known SID when count-slot %s fails', async (kind) => {
    await withMemory((h) => {
      if (kind === 'allocation') h.faults.uint32Allocation = true
      else vi.spyOn(koffi, 'encode').mockImplementationOnce(() => { throw new Error('count slot encoding failed') })
      expect(() => makeWellKnownSid(h.api, abi.WinWorldSid)).toThrow(`count slot ${kind} failed`)
      h.assertReleased()
      expect(h.calls.createWellKnownSid).not.toHaveBeenCalled()
    })
  })

  it('releases sandbox Low SID when subsequent world-SID creation fails', async () => {
    await withMemory(async (h) => {
      h.calls.createWellKnownSid.mockReturnValueOnce(1).mockReturnValueOnce(0)
      const sandbox = new AclSandbox({ writableDirs: [], tempDir: null, mode: 'read-only' })
      await expect(sandbox.init()).rejects.toMatchObject({ api: 'CreateWellKnownSid' })
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledTimes(2)
      expect(h.calls.closeHandle.mock.calls).toEqual([[100n], [101n]])
      sandbox.dispose()
      h.assertReleased()
    })
  })

  it('releases initialized sandbox SIDs and leaves repeated sandbox disposal empty', async () => {
    await withMemory(async (h) => {
      const sandbox = new AclSandbox({ writableDirs: [], tempDir: null, mode: 'read-only' })
      await sandbox.init()
      expect([...h.allocations.values()].filter(value => value.kind === 'sid')).toHaveLength(3)
      sandbox.dispose()
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledTimes(4)
      sandbox.dispose()
      expect(h.calls.localFree).toHaveBeenCalledTimes(4)
      expect(h.calls.closeHandle.mock.calls).toEqual([[100n], [101n], [102n]])
    })
  })

  it('reclaims all sandbox SIDs when restricted-token construction fails', async () => {
    await withMemory(async (h) => {
      h.calls.createRestrictedToken.mockReturnValueOnce(0)
      const sandbox = new AclSandbox({ writableDirs: [], tempDir: null, mode: 'read-only' })
      await expect(sandbox.init()).rejects.toMatchObject({ api: 'CreateRestrictedToken' })
      h.assertReleased()
      expect(h.calls.localFree).toHaveBeenCalledTimes(3)
    })
  })
})
