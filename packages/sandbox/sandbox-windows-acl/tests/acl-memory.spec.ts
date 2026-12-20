/** Real native allocations with stubbed Win32 calls exercise ACL ownership on every host. */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { grantWrite, revokeWrite, withPathLock } from '../src/acl.ts'
import type { NativePtr, Win32Bindings } from '../src/ffi.ts'
import * as abi from '../src/win32-abi.ts'

// Production's lazy require uses this object; Koffi's ESM facade is a different object.
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']
const nativeAlloc = koffi.alloc
const nativeFree = koffi.free
const nativeEncode = koffi.encode
const nativeDecode = koffi.decode
const concatIdentity: unknown = Object.getOwnPropertyDescriptor(Buffer, 'concat')?.value
const PVOID = koffi.pointer('void')

type Allocation = {
  domain: 'koffi' | 'local'
  kind: 'overlapped' | 'slot' | 'descriptor' | 'label' | 'merged'
  bytes: number
}
type OutputSlot = 'descriptor' | 'dacl' | 'sacl' | 'merged'

function withMemory(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const allocations = new Map<NativePtr, Allocation>()
  const inputs = new Map<NativePtr, number>()
  const root = mkdtempSync(join(tmpdir(), 'dsh-acl-memory-'))
  try {
    run(createFixture(root, allocations, inputs))
  } finally {
    vi.restoreAllMocks()
    // Every product allocation is asserted before rescue; input SIDs are fixture-owned.
    for (const pointer of allocations.keys()) nativeFree(pointer)
    for (const pointer of inputs.keys()) nativeFree(pointer)
    rmSync(root, { recursive: true, force: true })
  }
}

function createFixture(root: string, allocations: Map<NativePtr, Allocation>, inputs: Map<NativePtr, number>) {
  const wrongAllocator: string[] = []
  const handles = new Set<NativePtr>()
  const locks = new Map<NativePtr, NativePtr>()
  const state: {
    security: 'merge' | 'exact' | 'no-dacl'
    allocationFailure: number
    decodeFailure?: OutputSlot
    releaseFailure?: Allocation['kind']
    releaseMode: 'return' | 'throw'
  } = { security: 'merge', allocationFailure: 0, releaseMode: 'throw' }
  const counts = { koffiAttempts: 0, koffiAllocated: 0, koffiFreed: 0, localAllocated: 0, localFreed: 0 }
  const errors = {
    allocation: new Error('native allocation failed'),
    decode: new Error('native pointer decode failed'),
    cleanup: new Error('native cleanup failed'),
    operation: new Error('native operation failed'),
  }
  const outputSlots = new Map<OutputSlot, NativePtr>()
  const decodes = { descriptor: 0, dacl: 0, sacl: 0, merged: 0 }
  const events: string[] = []
  let nextHandle = 100n
  const allocateLocal = (bytes: number, kind: Allocation['kind']): NativePtr => {
    const pointer = nativeAlloc('uint8', bytes) as NativePtr
    allocations.set(pointer, { domain: 'local', kind, bytes })
    counts.localAllocated += 1
    return pointer
  }
  const assertLive = (pointer: NativePtr): void => {
    const address = koffi.address(pointer)
    const product = [...allocations].some(([base, allocation]) => {
      const start = koffi.address(base)
      return address >= start && address < start + BigInt(allocation.bytes)
    })
    const input = [...inputs].some(([base, bytes]) => {
      const start = koffi.address(base)
      return address >= start && address < start + BigInt(bytes)
    })
    expect(product || input, 'native pointer must still have a live owner').toBe(true)
  }
  const createSid = (authority: number, subAuthority: number): NativePtr => {
    const sid = nativeAlloc('uint8', 12) as NativePtr
    inputs.set(sid, 12)
    nativeEncode(sid, 'uint8', 1)
    nativeEncode(sid, 1, 'uint8', 1)
    nativeEncode(sid, 7, 'uint8', authority)
    nativeEncode(sid, 8, 'uint32', subAuthority)
    return sid
  }
  const sid = createSid(5, 42)
  const low = createSid(16, 4096)
  const world = createSid(1, 0)
  const writeAcl = (pointer: NativePtr, bytes: number, entries: number): void => {
    nativeEncode(pointer, 'uint8', abi.ACL_REVISION)
    nativeEncode(pointer, 2, 'uint16', bytes)
    nativeEncode(pointer, 4, 'uint16', entries)
  }
  const writeAce = (pointer: NativePtr, offset: number, type: number, flags: number, mask: number, trustee: NativePtr): void => {
    nativeEncode(pointer, offset, 'uint8', type)
    nativeEncode(pointer, offset + 1, 'uint8', flags)
    nativeEncode(pointer, offset + 2, 'uint16', 20)
    nativeEncode(pointer, offset + 4, 'uint32', mask)
    for (let index = 0; index < 12; index += 1) {
      nativeEncode(pointer, offset + 8 + index, 'uint8', nativeDecode(trustee, index, 'uint8'))
    }
  }

  vi.spyOn(koffi, 'alloc').mockImplementation((type, length) => {
    counts.koffiAttempts += 1
    if (counts.koffiAttempts === state.allocationFailure) throw errors.allocation
    const pointer = nativeAlloc(type, length) as NativePtr
    const bytes = koffi.sizeof(type) * length
    allocations.set(pointer, { domain: 'koffi', kind: bytes === 32 ? 'overlapped' : 'slot', bytes })
    counts.koffiAllocated += 1
    return pointer
  })
  vi.spyOn(koffi, 'free').mockImplementation((pointer: NativePtr) => {
    const allocation = allocations.get(pointer)
    if (allocation?.domain !== 'koffi') {
      wrongAllocator.push('koffi.free received a LocalAlloc, borrowed, or released pointer')
      throw new Error('wrong native allocator')
    }
    if (allocation.kind === state.releaseFailure) {
      delete state.releaseFailure
      throw errors.cleanup
    }
    nativeFree(pointer)
    allocations.delete(pointer)
    for (const [name, slot] of outputSlots) if (slot === pointer) outputSlots.delete(name)
    counts.koffiFreed += 1
  })
  vi.spyOn(koffi, 'decode').mockImplementation((pointer, ...args) => {
    if (typeof pointer === 'bigint') assertLive(pointer as NativePtr)
    for (const [name, slot] of outputSlots) {
      if (pointer !== slot) continue
      decodes[name] += 1
      if (state.decodeFailure === name) {
        delete state.decodeFailure
        throw errors.decode
      }
    }
    const value: unknown = Reflect.apply(nativeDecode, koffi, [pointer, ...args])
    return value
  })
  const calls = {
    getTempPathW: vi.fn((_length: number, buffer: Buffer) => {
      buffer.write(root, 'utf16le')
      return root.length
    }),
    createFileW: vi.fn((): NativePtr => {
      const handle = nextHandle++ as NativePtr
      handles.add(handle)
      return handle
    }),
    lockFileEx: vi.fn((handle: NativePtr, _flags: number, _reserved: number, _low: number, _high: number, overlapped: NativePtr) => {
      expect(allocations.get(overlapped)?.kind).toBe('overlapped')
      expect(Buffer.from(koffi.view(overlapped, 32))).toEqual(Buffer.alloc(32))
      locks.set(handle, overlapped)
      return 1
    }),
    unlockFileEx: vi.fn((handle: NativePtr, _reserved: number, _low: number, _high: number, overlapped: NativePtr) => {
      expect(locks.get(handle)).toBe(overlapped)
      expect(allocations.get(overlapped)?.kind).toBe('overlapped')
      locks.delete(handle)
      return 1
    }),
    closeHandle: vi.fn((handle: NativePtr) => {
      expect(handles.delete(handle), 'each acquired handle closes once').toBe(true)
      locks.delete(handle)
      return 1
    }),
    getNamedSecurityInfoW: vi.fn((
      _path: string, _type: number, _information: number,
      ownerSlot: NativePtr, groupSlot: NativePtr, daclSlot: NativePtr, saclSlot: NativePtr, descriptorSlot: NativePtr,
    ) => {
      outputSlots.set('descriptor', descriptorSlot)
      outputSlots.set('dacl', daclSlot)
      outputSlots.set('sacl', saclSlot)
      const descriptor = allocateLocal(128, 'descriptor')
      const dacl = (koffi.address(descriptor) + 32n) as NativePtr
      const sacl = (koffi.address(descriptor) + 96n) as NativePtr
      if (state.security === 'exact') {
        writeAcl(dacl, 48, 2)
        writeAce(dacl, 8, abi.ACCESS_DENIED_ACE_TYPE, abi.CONTAINER_INHERIT_ACE, abi.FILE_DELETE_CHILD, world)
        writeAce(dacl, 28, abi.ACCESS_ALLOWED_ACE_TYPE, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, abi.GRANT_MASK, sid)
        writeAcl(sacl, 28, 1)
        writeAce(sacl, 8, abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT,
          abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, low)
      } else writeAcl(dacl, 8, 0)
      nativeEncode(ownerSlot, PVOID, 0n)
      nativeEncode(groupSlot, PVOID, 0n)
      nativeEncode(daclSlot, PVOID, state.security === 'no-dacl' ? 0n : dacl)
      nativeEncode(saclSlot, PVOID, state.security === 'exact' ? sacl : 0n)
      nativeEncode(descriptorSlot, PVOID, descriptor)
      return abi.ERROR_SUCCESS
    }),
    localAlloc: vi.fn((_flags: number, bytes: number): NativePtr => allocateLocal(bytes, 'label')),
    localFree: vi.fn((pointer: NativePtr): NativePtr => {
      const allocation = allocations.get(pointer)
      if (allocation?.domain !== 'local') {
        wrongAllocator.push('LocalFree received a Koffi, borrowed, or released pointer')
        return pointer
      }
      events.push(`free:${allocation.kind}`)
      if (allocation.kind === state.releaseFailure) {
        delete state.releaseFailure
        if (state.releaseMode === 'throw') throw errors.cleanup
        return pointer
      }
      nativeFree(pointer)
      allocations.delete(pointer)
      counts.localFreed += 1
      return 0n as NativePtr
    }),
    getLengthSid: vi.fn(() => 12),
    initializeAcl: vi.fn((pointer: NativePtr, bytes: number) => {
      assertLive(pointer)
      writeAcl(pointer, bytes, 0)
      return 1
    }),
    addMandatoryAce: vi.fn((pointer: NativePtr, _revision: number, flags: number, mask: number, trustee: NativePtr) => {
      assertLive(pointer)
      nativeEncode(pointer, 4, 'uint16', 1)
      writeAce(pointer, 8, abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags, mask, trustee)
      return 1
    }),
    setEntriesInAclW: vi.fn((_count: number, _entries: Buffer, oldAcl: NativePtr | null, slot: NativePtr) => {
      events.push('merge')
      if (oldAcl !== null) assertLive(oldAcl)
      outputSlots.set('merged', slot)
      const merged = allocateLocal(8, 'merged')
      writeAcl(merged, 8, 0)
      nativeEncode(slot, PVOID, merged)
      return abi.ERROR_SUCCESS
    }),
    setNamedSecurityInfoW: vi.fn((
      _path: string, _type: number, _information: number, _owner: null, _group: null,
      dacl: NativePtr | null, sacl: NativePtr | null,
    ) => {
      events.push('apply')
      if (dacl !== null) assertLive(dacl)
      if (sacl !== null) assertLive(sacl)
      return abi.ERROR_SUCCESS
    }),
    getLastError: vi.fn(() => 87),
    formatMessageW: vi.fn(() => 0),
  }
  const bindings: Partial<Win32Bindings> = calls
  const assertRemaining = (remaining: Allocation[], openHandles = 0): void => {
    expect(wrongAllocator).toEqual([])
    expect([...allocations.values()]).toEqual(remaining)
    expect(handles.size).toBe(openHandles)
    expect([...locks]).toEqual([])
  }
  return {
    api: bindings as Win32Bindings, calls, state, counts, decodes, errors, events, sid, low, world,
    path: join(root, 'workspace'), assertRemaining,
    assertReleased: () => { assertRemaining([]) },
  }
}

afterEach(() => {
  expect(koffi.alloc).toBe(nativeAlloc)
  expect(koffi.free).toBe(nativeFree)
  expect(koffi.encode).toBe(nativeEncode)
  expect(koffi.decode).toBe(nativeDecode)
  const restoredConcat: unknown = Object.getOwnPropertyDescriptor(Buffer, 'concat')?.value
  expect(typeof restoredConcat).toBe('function')
  expect(restoredConcat).toBe(concatIdentity)
})

describe('ACL native memory ownership', () => {
  it('releases temporary records and LocalAlloc results after independent grant merges', () => {
    withMemory((h) => {
      for (let iteration = 0; iteration < 3; iteration += 1) {
        grantWrite(h.api, h.path, h.sid, h.low, h.world)
        h.assertReleased()
      }
      expect(h.counts).toEqual({ koffiAttempts: 21, koffiAllocated: 21, koffiFreed: 21, localAllocated: 9, localFreed: 9 })
      expect(h.calls.setNamedSecurityInfoW).toHaveBeenCalledTimes(3)
      expect(h.events).toEqual(Array.from({ length: 3 }, () => ['merge', 'free:descriptor', 'apply', 'free:merged', 'free:label']).flat())
    })
  })

  it('releases the descriptor and temporary records when an exact grant skips the merge', () => {
    withMemory((h) => {
      h.state.security = 'exact'
      grantWrite(h.api, h.path, h.sid, h.low, h.world)
      expect(h.calls.setEntriesInAclW).not.toHaveBeenCalled()
      expect(h.calls.setNamedSecurityInfoW).not.toHaveBeenCalled()
      h.assertReleased()
      expect(h.counts.koffiFreed).toBe(6)
      expect(h.counts.localFreed).toBe(1)
    })
  })

  it('releases the descriptor and temporary records when there is no DACL to revoke', () => {
    withMemory((h) => {
      h.state.security = 'no-dacl'
      expect(revokeWrite(h.api, h.path, h.sid)).toBe(false)
      expect(h.calls.setEntriesInAclW).not.toHaveBeenCalled()
      expect(h.calls.setNamedSecurityInfoW).not.toHaveBeenCalled()
      h.assertReleased()
      expect(h.counts.koffiFreed).toBe(6)
      expect(h.counts.localFreed).toBe(1)
    })
  })

  it('releases the descriptor, merged ACL, and temporary records after a revoke that clears the label', () => {
    withMemory((h) => {
      expect(revokeWrite(h.api, h.path, h.sid)).toBe(true)
      expect(h.calls.setEntriesInAclW).toHaveBeenCalledOnce()
      expect(h.calls.setNamedSecurityInfoW).toHaveBeenCalledOnce()
      expect(h.calls.setNamedSecurityInfoW.mock.calls[0]?.[2]).toBe(abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION)
      expect(h.calls.localAlloc).not.toHaveBeenCalled()
      h.assertReleased()
      expect(h.counts).toEqual({ koffiAttempts: 7, koffiAllocated: 7, koffiFreed: 7, localAllocated: 2, localFreed: 2 })
      expect(h.events).toEqual(['merge', 'free:descriptor', 'apply', 'free:merged'])
    })
  })

  it('releases the descriptor and built label when concatenating entries throws before ownership transfer', () => {
    withMemory((h) => {
      const concat = vi.spyOn(Buffer, 'concat').mockImplementationOnce(() => { throw h.errors.operation })
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.operation)
      expect(concat).toHaveBeenCalledOnce()
      expect(h.calls.localAlloc).toHaveBeenCalledOnce()
      expect(h.calls.setEntriesInAclW).not.toHaveBeenCalled()
      h.assertReleased()
      expect(h.counts.localAllocated).toBe(2)
      expect(h.counts.localFreed).toBe(2)
    })
  })

  it.each([1, 2, 3, 4, 5, 6, 7])('releases the acquired prefix when native allocation %s fails', (failureAt) => {
    withMemory((h) => {
      h.state.allocationFailure = failureAt
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.allocation)
      h.assertReleased()
      expect(h.counts.koffiAllocated).toBe(failureAt - 1)
      expect(h.counts.koffiFreed).toBe(failureAt - 1)
      expect(h.calls.closeHandle).toHaveBeenCalledOnce()
    })
  })

  it('releases the descriptor and temporary records when the label allocation returns NULL', () => {
    withMemory((h) => {
      h.calls.localAlloc.mockReturnValueOnce(0n as NativePtr)
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow('LocalAlloc')
      h.assertReleased()
      expect(h.calls.initializeAcl).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['lockFileEx', 0, 'LockFileEx'],
    ['getNamedSecurityInfoW', 5, 'GetNamedSecurityInfoW'],
    ['initializeAcl', 0, 'InitializeAcl'],
    ['setEntriesInAclW', 5, 'SetEntriesInAclW'],
    ['setNamedSecurityInfoW', 5, 'SetNamedSecurityInfoW'],
    ['unlockFileEx', 0, 'UnlockFileEx'],
  ] as const)('releases known resources when %s returns %s', (method, result, api) => {
    withMemory((h) => {
      h.calls[method].mockReturnValueOnce(result)
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(api)
      h.assertReleased()
    })
  })

  it('releases merge inputs and its out-slot when a successful merge returns no ACL', () => {
    withMemory((h) => {
      h.calls.setEntriesInAclW.mockReturnValueOnce(abi.ERROR_SUCCESS)
      h.calls.getLastError.mockImplementation(() => h.calls.localFree.mock.calls.length === 0 ? 87 : 99)
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow('SetEntriesInAclW failed (Win32 87)')
      h.assertReleased()
      expect(h.calls.getLastError()).toBe(99)
      expect(h.calls.setNamedSecurityInfoW).not.toHaveBeenCalled()
    })
  })

  it.each([
    'lockFileEx', 'getNamedSecurityInfoW', 'initializeAcl', 'addMandatoryAce',
    'setEntriesInAclW', 'setNamedSecurityInfoW', 'unlockFileEx',
  ] as const)('releases known resources when %s throws', (method) => {
    withMemory((h) => {
      h.calls[method].mockImplementationOnce(() => { throw h.errors.operation })
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.operation)
      h.assertReleased()
    })
  })

  it('releases an acquired descriptor when decoding its borrowed ACL fails', () => {
    withMemory((h) => {
      h.state.decodeFailure = 'dacl'
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.decode)
      h.assertReleased()
      expect(h.decodes.descriptor).toBe(1)
      expect(h.decodes.dacl).toBe(1)
      expect(h.calls.localAlloc).not.toHaveBeenCalled()
    })
  })

  it.each(['descriptor', 'merged'] as const)('does not retry or guess an owner when the first %s decode fails', (kind) => {
    withMemory((h) => {
      h.state.decodeFailure = kind
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.decode)
      // The output never became a known owner; rescue must not be counted as product cleanup.
      h.assertRemaining([{ domain: 'local', kind, bytes: kind === 'descriptor' ? 128 : 8 }])
      expect(h.decodes[kind]).toBe(1)
      expect(h.calls.setNamedSecurityInfoW).not.toHaveBeenCalled()
    })
  })

  it('keeps the action error when unlocking throws and still closes and frees the lock record', () => {
    withMemory((h) => {
      h.calls.unlockFileEx.mockImplementationOnce(() => { throw h.errors.cleanup })
      expect(() => withPathLock(h.api, h.path, () => { throw h.errors.operation })).toThrow(h.errors.operation)
      h.assertReleased()
      expect(h.calls.closeHandle).toHaveBeenCalledOnce()
    })
  })

  it('keeps the apply error when a cleanup throws and still releases the remaining owners', () => {
    withMemory((h) => {
      h.state.releaseFailure = 'merged'
      h.calls.setNamedSecurityInfoW.mockReturnValueOnce(5)
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow('SetNamedSecurityInfoW failed (Win32 5)')
      h.assertRemaining([{ domain: 'local', kind: 'merged', bytes: 8 }])
      expect(h.events).toContain('free:label')
    })
  })

  it('applies after a descriptor LocalFree result failure and preserves that error over a later unlock exception', () => {
    withMemory((h) => {
      h.state.releaseFailure = 'descriptor'
      h.state.releaseMode = 'return'
      h.calls.getLastError.mockImplementation(() => h.events.includes('apply') || h.counts.localFreed > 0 ? 99 : 87)
      h.calls.unlockFileEx.mockImplementationOnce(() => { throw h.errors.cleanup })
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow('LocalFree failed (Win32 87)')
      h.assertRemaining([{ domain: 'local', kind: 'descriptor', bytes: 128 }])
      expect(h.calls.getLastError()).toBe(99)
      expect(h.calls.setNamedSecurityInfoW).toHaveBeenCalledOnce()
      expect(h.events).toEqual(['merge', 'free:descriptor', 'apply', 'free:merged', 'free:label'])
    })
  })

  it('stops apply after a descriptor LocalFree exception and still releases merged and label ACLs', () => {
    withMemory((h) => {
      h.state.releaseFailure = 'descriptor'
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.cleanup)
      h.assertRemaining([{ domain: 'local', kind: 'descriptor', bytes: 128 }])
      expect(h.calls.setNamedSecurityInfoW).not.toHaveBeenCalled()
      expect(h.events).toEqual(['merge', 'free:descriptor', 'free:merged', 'free:label'])
    })
  })

  it('continues releasing the read descriptor, remaining slots, and lock when one native free throws', () => {
    withMemory((h) => {
      h.state.releaseFailure = 'slot'
      expect(() => { grantWrite(h.api, h.path, h.sid, h.low, h.world) }).toThrow(h.errors.cleanup)
      h.assertRemaining([{ domain: 'koffi', kind: 'slot', bytes: koffi.sizeof(PVOID) }])
      expect(h.calls.closeHandle).toHaveBeenCalledOnce()
    })
  })

  it.each(['return', 'throw'] as const)('frees the OVERLAPPED when CloseHandle fails by %s', (mode) => {
    withMemory((h) => {
      if (mode === 'return') h.calls.closeHandle.mockReturnValueOnce(0)
      else h.calls.closeHandle.mockImplementationOnce(() => { throw h.errors.cleanup })
      expect(() => withPathLock(h.api, h.path, () => 42)).toThrow(mode === 'return' ? 'CloseHandle' : h.errors.cleanup.message)
      h.assertRemaining([], 1)
      expect(h.calls.closeHandle).toHaveBeenCalledOnce()
    })
  })

  it('captures the lock error before handle cleanup can replace last-error', () => {
    withMemory((h) => {
      h.calls.lockFileEx.mockReturnValueOnce(0)
      h.calls.getLastError.mockImplementation(() => h.calls.closeHandle.mock.calls.length === 0 ? 87 : 99)
      expect(() => withPathLock(h.api, h.path, () => 42)).toThrow('LockFileEx failed (Win32 87)')
      h.assertReleased()
    })
  })
})
