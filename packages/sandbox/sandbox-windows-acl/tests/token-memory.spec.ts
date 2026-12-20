/** Real Koffi memory and stubbed Win32 calls exercise token setup ownership on every host. */
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Win32Error } from '@deepseek-ai/dsh-win32-process'
import type { NativePtr, Win32Bindings } from '../src/ffi.ts'
import { createRestrictedToken, openCurrentProcessToken, setTokenDefaultDaclGrant } from '../src/token.ts'
import * as abi from '../src/win32-abi.ts'

// Production's lazy require uses the CJS object, not Koffi's ESM facade.
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']
const nativeAlloc = koffi.alloc
const nativeFree = koffi.free
const nativeDecode = koffi.decode
const nativeEncode = koffi.encode
const bufferAllocIdentity: unknown = Object.getOwnPropertyDescriptor(Buffer, 'alloc')?.value
const writeBigUInt64Identity: unknown = Object.getOwnPropertyDescriptor(Buffer.prototype, 'writeBigUInt64LE')?.value
const PVOID = koffi.pointer('void')

type Allocation = { domain: 'koffi' | 'local'; bytes: number }
type HandleKind = 'process' | 'current-token' | 'restricted-token'
type Output = 'current-token' | 'restricted-token' | 'dacl'

function withMemory(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const allocations = new Map<NativePtr, Allocation>()
  const inputs = new Map<NativePtr, number>()
  try {
    run(createFixture(allocations, inputs))
  } finally {
    vi.restoreAllMocks()
    // Tests assert product ownership before this rescue; fixture inputs never belong to production.
    for (const pointer of allocations.keys()) nativeFree(pointer)
    for (const pointer of inputs.keys()) nativeFree(pointer)
  }
}

function createFixture(allocations: Map<NativePtr, Allocation>, inputs: Map<NativePtr, number>) {
  const handles = new Map<NativePtr, HandleKind>()
  const outputSlots = new Map<Output, NativePtr>()
  const errors = {
    allocation: new Error('native allocation failed'),
    decode: new Error('native owner decode failed'),
    operation: new Error('native operation failed'),
    cleanup: new Error('native cleanup failed'),
    secondaryCleanup: new Error('another native cleanup failed'),
  }
  const state: {
    allocationFailure: number
    decodeFailure?: Output
    closeFailure?: HandleKind
    closeMode: 'return' | 'throw'
    freeFailure: number
    localFreeFailure?: 'return' | 'throw'
    nullOutput?: Output
    cleanupLastError?: number
    lastError: number
  } = { allocationFailure: 0, closeMode: 'return', freeFailure: 0, lastError: 87 }
  const counts = { koffiAttempts: 0, koffiAllocated: 0, koffiFreed: 0, koffiBytes: 0, freeAttempts: 0, localAllocated: 0, localFreed: 0 }
  const decodes = { 'current-token': 0, 'restricted-token': 0, dacl: 0 }
  const invalidReleases: string[] = []
  const failedFrees: Allocation[] = []
  const events: string[] = []
  let nextHandle = 1000n
  const makeHandle = (kind: HandleKind): NativePtr => {
    const handle = nextHandle++ as NativePtr
    handles.set(handle, kind)
    return handle
  }
  const makeInput = (bytes: number): NativePtr => {
    const pointer = nativeAlloc('uint8', bytes) as NativePtr
    inputs.set(pointer, bytes)
    return pointer
  }
  const sid = makeInput(12)
  const world = makeInput(12)
  const oldAclOwner = makeInput(32)
  const oldAcl = (koffi.address(oldAclOwner) + 8n) as NativePtr
  const callerToken = 20n as NativePtr
  const callerCurrentToken = 21n as NativePtr
  const assertLive = (pointer: NativePtr): void => {
    const address = koffi.address(pointer)
    const owners = [...allocations].map(([base, allocation]) => [base, allocation.bytes] as const)
    const live = [...owners, ...inputs].some(([base, bytes]) => {
      const start = koffi.address(base)
      return address >= start && address < start + BigInt(bytes)
    })
    expect(live, 'native pointer still has a live owner').toBe(true)
  }
  const writeOutput = (name: Output, slot: NativePtr, pointer: NativePtr): void => {
    expect(allocations.get(slot)?.domain).toBe('koffi')
    outputSlots.set(name, slot)
    nativeEncode(slot, PVOID, pointer)
  }

  vi.spyOn(koffi, 'alloc').mockImplementation((type, length) => {
    counts.koffiAttempts += 1
    if (counts.koffiAttempts === state.allocationFailure) throw errors.allocation
    const pointer = nativeAlloc(type, length) as NativePtr
    const bytes = koffi.sizeof(type) * length
    allocations.set(pointer, { domain: 'koffi', bytes })
    counts.koffiAllocated += 1
    counts.koffiBytes += bytes
    return pointer
  })
  vi.spyOn(koffi, 'free').mockImplementation((pointer: NativePtr) => {
    const allocation = allocations.get(pointer)
    if (allocation?.domain !== 'koffi') {
      invalidReleases.push('Koffi free received a foreign, borrowed, or released pointer')
      throw new Error('wrong native allocator')
    }
    counts.freeAttempts += 1
    if (counts.freeAttempts === state.freeFailure) {
      failedFrees.push(allocation)
      throw errors.cleanup
    }
    nativeFree(pointer)
    allocations.delete(pointer)
    for (const [name, slot] of outputSlots) if (slot === pointer) outputSlots.delete(name)
    counts.koffiFreed += 1
    events.push('free:slot')
  })
  vi.spyOn(koffi, 'decode').mockImplementation((pointer, ...args) => {
    if (typeof pointer === 'bigint') assertLive(pointer as NativePtr)
    for (const [name, slot] of outputSlots) {
      if (pointer !== slot) continue
      decodes[name] += 1
      if (state.decodeFailure === name) throw errors.decode
    }
    const result: unknown = Reflect.apply(nativeDecode, koffi, [pointer, ...args])
    return result
  })

  const calls = {
    openProcess: vi.fn((_access: number, _inherit: number, _pid: number): NativePtr => makeHandle('process')),
    openProcessToken: vi.fn((process: NativePtr, _access: number, slot: NativePtr) => {
      expect(handles.get(process)).toBe('process')
      writeOutput('current-token', slot, state.nullOutput === 'current-token' ? 0n as NativePtr : makeHandle('current-token'))
      return 1
    }),
    createRestrictedToken: vi.fn((
      currentToken: NativePtr, _flags: number, _disableCount: number, _disableSids: null,
      _privilegeCount: number, _privileges: null, _restrictCount: number, _restrictSids: Buffer, slot: NativePtr,
    ) => {
      expect(currentToken).toBe(callerCurrentToken)
      writeOutput('restricted-token', slot, state.nullOutput === 'restricted-token' ? 0n as NativePtr : makeHandle('restricted-token'))
      return 1
    }),
    closeHandle: vi.fn((handle: NativePtr) => {
      const kind = handles.get(handle)
      if (kind === undefined) {
        invalidReleases.push('CloseHandle received a caller-owned or released handle')
        throw new Error('invalid handle release')
      }
      events.push(`close:${kind}`)
      if (state.cleanupLastError !== undefined) state.lastError = state.cleanupLastError
      if (state.closeFailure === kind) {
        if (state.closeMode === 'throw') throw errors.cleanup
        return 0
      }
      handles.delete(handle)
      return 1
    }),
    getTokenInformation: vi.fn((token: NativePtr, cls: number, info: Buffer | null, length: number, needed: NativePtr) => {
      expect(token).toBe(callerToken)
      expect(cls).toBe(abi.TokenDefaultDacl)
      expect(allocations.get(needed)).toEqual({ domain: 'koffi', bytes: 4 })
      nativeEncode(needed, 'uint32', 8)
      if (info === null) return 0
      expect(length).toBe(info.length)
      info.writeBigUInt64LE(oldAcl, 0)
      return 1
    }),
    setEntriesInAclW: vi.fn((count: number, entries: Buffer, currentAcl: NativePtr | null, slot: NativePtr) => {
      expect(count).toBe(1)
      expect(entries.length).toBe(abi.EXPLICIT_ACCESS_W_SIZE)
      expect(currentAcl).toBe(oldAcl)
      assertLive(oldAcl)
      if (state.nullOutput === 'dacl') {
        writeOutput('dacl', slot, 0n as NativePtr)
        return abi.ERROR_SUCCESS
      }
      const merged = nativeAlloc('uint8', 8) as NativePtr
      allocations.set(merged, { domain: 'local', bytes: 8 })
      counts.localAllocated += 1
      writeOutput('dacl', slot, merged)
      events.push('merge')
      return abi.ERROR_SUCCESS
    }),
    setTokenInformation: vi.fn((token: NativePtr, cls: number, info: Buffer, length: number) => {
      expect(token).toBe(callerToken)
      expect(cls).toBe(abi.TokenDefaultDacl)
      expect(length).toBe(8)
      expect(allocations.get(info.readBigUInt64LE(0) as NativePtr)).toEqual({ domain: 'local', bytes: 8 })
      assertLive(oldAcl)
      events.push('apply')
      return 1
    }),
    localFree: vi.fn((pointer: NativePtr): NativePtr => {
      if (allocations.get(pointer)?.domain !== 'local') {
        invalidReleases.push('LocalFree received a Koffi, borrowed, or released pointer')
        return pointer
      }
      events.push('free:dacl')
      if (state.cleanupLastError !== undefined) state.lastError = state.cleanupLastError
      if (state.localFreeFailure === 'throw') throw errors.cleanup
      if (state.localFreeFailure === 'return') return pointer
      nativeFree(pointer)
      allocations.delete(pointer)
      counts.localFreed += 1
      return 0n as NativePtr
    }),
    getLastError: vi.fn(() => state.lastError),
    formatMessageW: vi.fn(() => 0),
  }
  const bindings: Partial<Win32Bindings> = calls
  const assertRemaining = (memory: Allocation[] = [], openHandles: HandleKind[] = []): void => {
    expect(invalidReleases).toEqual([])
    expect([...allocations.values()]).toEqual(memory)
    expect([...handles.values()]).toEqual(openHandles)
  }
  return {
    api: bindings as Win32Bindings, calls, state, counts, errors, decodes, events, failedFrees,
    callerToken, callerCurrentToken, sid, world, assertRemaining,
    create: () => createRestrictedToken(bindings as Win32Bindings, callerCurrentToken, sid, [], { world }, 'read-only'),
    apply: () => { setTokenDefaultDaclGrant(bindings as Win32Bindings, callerToken, sid) },
  }
}

function failureOf(action: () => unknown): unknown {
  try {
    action()
  } catch (error) {
    return error
  }
  throw new Error('expected the operation to fail')
}

function expectWin32(error: unknown, api: string, code = 87): void {
  expect(error).toBeInstanceOf(Win32Error)
  expect(error).toMatchObject({ api, win32Code: code })
}

afterEach(() => {
  expect(koffi.alloc).toBe(nativeAlloc)
  expect(koffi.free).toBe(nativeFree)
  expect(koffi.decode).toBe(nativeDecode)
  expect(koffi.encode).toBe(nativeEncode)
  const restoredAlloc: unknown = Object.getOwnPropertyDescriptor(Buffer, 'alloc')?.value
  const restoredWrite: unknown = Object.getOwnPropertyDescriptor(Buffer.prototype, 'writeBigUInt64LE')?.value
  expect(restoredAlloc).toBe(bufferAllocIdentity)
  expect(restoredWrite).toBe(writeBigUInt64Identity)
})

describe('token setup native memory ownership', () => {
  it('releases current-token output slots before transferring each handle', () => {
    withMemory((h) => {
      for (let iteration = 0; iteration < 3; iteration += 1) {
        const token = openCurrentProcessToken(h.api)
        h.assertRemaining([], ['current-token'])
        expect(h.calls.closeHandle(token)).toBe(1)
        h.assertRemaining()
      }
      expect(h.counts.koffiAllocated).toBe(3)
      expect(h.counts.koffiFreed).toBe(3)
      expect(h.counts.koffiBytes).toBe(24)
    })
  })

  it('releases restricted-token output slots while leaving returned handles to the caller', () => {
    withMemory((h) => {
      const token = h.create()
      h.assertRemaining([], ['restricted-token'])
      expect(h.calls.closeHandle).not.toHaveBeenCalled()
      expect(h.calls.closeHandle(token)).toBe(1)
      h.assertRemaining()
      expect(h.counts.koffiFreed).toBe(1)
    })
  })

  it('releases both default-DACL slots and the merged ACL after apply', () => {
    withMemory((h) => {
      h.apply()
      h.assertRemaining()
      expect(h.counts.koffiAllocated).toBe(2)
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.counts.koffiBytes).toBe(12)
      expect(h.counts.localFreed).toBe(1)
      expect(h.calls.closeHandle).not.toHaveBeenCalled()
    })
  })

  it('reclaims the decoded token when the process handle cannot be closed', () => {
    withMemory((h) => {
      h.state.closeFailure = 'process'
      expect(() => openCurrentProcessToken(h.api)).toThrow(Win32Error)
      expect(h.events).toContain('close:current-token')
      h.assertRemaining([], ['process'])
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(2)
    })
  })
})

describe('token setup cleanup failures', () => {
  it.each([
    ['open', 1], ['restricted', 1], ['default-dacl', 1], ['default-dacl', 2],
  ] as const)('cleans previously acquired resources when %s allocation %i fails', (target, allocationFailure) => {
    withMemory((h) => {
      h.state.allocationFailure = allocationFailure
      const run = target === 'open' ? () => openCurrentProcessToken(h.api) : target === 'restricted' ? h.create : h.apply
      expect(failureOf(run)).toBe(h.errors.allocation)
      h.assertRemaining()
      expect(h.counts.koffiAttempts).toBe(allocationFailure)
      expect(h.counts.koffiAllocated).toBe(allocationFailure - 1)
      expect(h.counts.koffiFreed).toBe(allocationFailure - 1)
      if (target === 'open') expect(h.events).toEqual(['close:process'])
      else expect(h.calls.closeHandle).not.toHaveBeenCalled()
    })
  })

  it('rejects OpenProcess failure before allocating any output slot', () => {
    withMemory((h) => {
      h.calls.openProcess.mockReturnValue(0n as NativePtr)
      expectWin32(failureOf(() => openCurrentProcessToken(h.api)), 'OpenProcess')
      h.assertRemaining()
      expect(h.counts.koffiAttempts).toBe(0)
      expect(h.calls.closeHandle).not.toHaveBeenCalled()
    })
  })

  it.each(['return', 'throw'] as const)('releases the process and slot when OpenProcessToken fails by %s', (mode) => {
    withMemory((h) => {
      if (mode === 'return') h.calls.openProcessToken.mockReturnValue(0)
      else h.calls.openProcessToken.mockImplementation(() => { throw h.errors.operation })
      const failure = failureOf(() => openCurrentProcessToken(h.api))
      if (mode === 'return') expectWin32(failure, 'OpenProcessToken')
      else expect(failure).toBe(h.errors.operation)
      h.assertRemaining()
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(1)
      expect(h.decodes['current-token']).toBe(0)
      expect(h.counts.koffiFreed).toBe(1)
    })
  })

  it.each(['return', 'throw'] as const)('keeps the OpenProcessToken failure when process cleanup also fails by %s', (mode) => {
    withMemory((h) => {
      h.calls.openProcessToken.mockReturnValue(0)
      h.state.closeFailure = 'process'
      h.state.closeMode = mode
      h.state.cleanupLastError = 99
      expectWin32(failureOf(() => openCurrentProcessToken(h.api)), 'OpenProcessToken', 87)
      expect(h.state.lastError).toBe(99)
      h.assertRemaining([], ['process'])
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(1)
      expect(h.counts.koffiFreed).toBe(1)
    })
  })

  it('closes the known token and frees its slot even when process close throws', () => {
    withMemory((h) => {
      h.state.closeFailure = 'process'
      h.state.closeMode = 'throw'
      expect(failureOf(() => openCurrentProcessToken(h.api))).toBe(h.errors.cleanup)
      h.assertRemaining([], ['process'])
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(2)
      expect(h.decodes['current-token']).toBe(1)
    })
  })

  it('preserves the process-close error when closing the unpublished token also throws', () => {
    withMemory((h) => {
      h.state.closeFailure = 'process'
      const close = h.calls.closeHandle.getMockImplementation()
      if (close === undefined) throw new Error('missing handle cleanup fixture')
      h.calls.closeHandle.mockImplementationOnce(close)
        .mockImplementationOnce(() => { throw h.errors.secondaryCleanup })
      expectWin32(failureOf(() => openCurrentProcessToken(h.api)), 'CloseHandle')
      h.assertRemaining([], ['process', 'current-token'])
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(2)
      expect(h.counts.koffiFreed).toBe(1)
    })
  })

  it('preserves the scratch-free error when closing the unpublished restricted token also throws', () => {
    withMemory((h) => {
      h.state.freeFailure = 1
      h.calls.closeHandle.mockImplementation(() => { throw h.errors.secondaryCleanup })
      expect(failureOf(h.create)).toBe(h.errors.cleanup)
      h.assertRemaining([{ domain: 'koffi', bytes: 8 }], ['restricted-token'])
      expect(h.calls.closeHandle).toHaveBeenCalledTimes(1)
      expect(h.counts.freeAttempts).toBe(1)
    })
  })

  it.each(['current-token', 'restricted-token'] as const)('rejects NULL %s output and releases its scratch slot', (output) => {
    withMemory((h) => {
      h.state.nullOutput = output
      const run = output === 'current-token' ? () => openCurrentProcessToken(h.api) : h.create
      expectWin32(failureOf(run), output === 'current-token' ? 'OpenProcessToken' : 'CreateRestrictedToken')
      h.assertRemaining()
      expect(h.decodes[output]).toBe(1)
      expect(h.counts.koffiFreed).toBe(1)
    })
  })

  it.each(['current-token', 'restricted-token'] as const)('releases known resources after the first %s owner decode fails', (output) => {
    withMemory((h) => {
      h.state.decodeFailure = output
      const run = output === 'current-token' ? () => openCurrentProcessToken(h.api) : h.create
      expect(failureOf(run)).toBe(h.errors.decode)
      // A failed first decode gives production no handle value to reclaim safely.
      h.assertRemaining([], [output])
      expect(h.decodes[output]).toBe(1)
      expect(h.counts.koffiFreed).toBe(1)
      expect(h.events).not.toContain(`close:${output}`)
    })
  })

  it.each(['current-token', 'restricted-token'] as const)('does not transfer the %s if freeing its scratch slot throws', (output) => {
    withMemory((h) => {
      h.state.freeFailure = 1
      const run = output === 'current-token' ? () => openCurrentProcessToken(h.api) : h.create
      expect(failureOf(run)).toBe(h.errors.cleanup)
      h.assertRemaining([{ domain: 'koffi', bytes: 8 }])
      expect(h.events).toContain(`close:${output}`)
      expect(h.counts.freeAttempts).toBe(1)
    })
  })

  it.each(['return', 'throw'] as const)('frees the restricted-token slot when CreateRestrictedToken fails by %s', (mode) => {
    withMemory((h) => {
      if (mode === 'return') h.calls.createRestrictedToken.mockReturnValue(0)
      else h.calls.createRestrictedToken.mockImplementation(() => { throw h.errors.operation })
      const failure = failureOf(h.create)
      if (mode === 'return') expectWin32(failure, 'CreateRestrictedToken')
      else expect(failure).toBe(h.errors.operation)
      h.assertRemaining()
      expect(h.calls.closeHandle).not.toHaveBeenCalled()
      expect(h.decodes['restricted-token']).toBe(0)
    })
  })

  it('packs both workspace write capabilities without releasing caller-owned inputs', () => {
    withMemory((h) => {
      const token = createRestrictedToken(h.api, h.callerCurrentToken, h.sid, [h.sid, h.world], { world: h.world }, 'workspace-write')
      const call = h.calls.createRestrictedToken.mock.calls[0]
      expect(call?.[1]).toBe(abi.DISABLE_MAX_PRIVILEGE | abi.WRITE_RESTRICTED)
      expect(call?.[6]).toBe(4)
      expect(call?.[7].length).toBe(4 * abi.SID_AND_ATTRIBUTES_SIZE)
      h.assertRemaining([], ['restricted-token'])
      expect(h.calls.closeHandle(token)).toBe(1)
      h.assertRemaining()
    })
  })

  it.each(['size-return', 'size-throw', 'read-return', 'read-throw'] as const)('frees the default-DACL size slot when its %s fails', (target) => {
    withMemory((h) => {
      const information = h.calls.getTokenInformation.getMockImplementation()
      if (information === undefined) throw new Error('missing token information fixture')
      h.calls.getTokenInformation.mockImplementation((...args) => {
        const isSizeProbe = args[2] === null
        if ((isSizeProbe && target.startsWith('size')) || (!isSizeProbe && target.startsWith('read'))) {
          if (target.endsWith('throw')) throw h.errors.operation
          return 0
        }
        return information(...args)
      })
      const failure = failureOf(h.apply)
      if (target.endsWith('throw')) expect(failure).toBe(h.errors.operation)
      else expectWin32(failure, 'GetTokenInformation')
      h.assertRemaining()
      expect(h.counts.koffiAllocated).toBe(1)
      expect(h.counts.koffiFreed).toBe(1)
      expect(h.calls.setEntriesInAclW).not.toHaveBeenCalled()
    })
  })

  it('frees the size slot when the token has no default DACL', () => {
    withMemory((h) => {
      h.calls.getTokenInformation.mockImplementation((_token, _cls, info, _length, needed) => {
        nativeEncode(needed, 'uint32', 8)
        if (info !== null) info.writeBigUInt64LE(0n, 0)
        return info === null ? 0 : 1
      })
      expect(h.apply).toThrow(/no default DACL/u)
      h.assertRemaining()
      expect(h.counts.koffiFreed).toBe(1)
      expect(h.calls.setEntriesInAclW).not.toHaveBeenCalled()
    })
  })

  it.each(['return', 'throw'] as const)('releases both scratch slots when the default-DACL merge fails by %s', (mode) => {
    withMemory((h) => {
      if (mode === 'return') h.calls.setEntriesInAclW.mockReturnValue(5)
      else h.calls.setEntriesInAclW.mockImplementation(() => { throw h.errors.operation })
      const failure = failureOf(h.apply)
      if (mode === 'return') expectWin32(failure, 'SetEntriesInAclW', 5)
      else expect(failure).toBe(h.errors.operation)
      h.assertRemaining()
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.decodes.dacl).toBe(0)
      expect(h.calls.localFree).not.toHaveBeenCalled()
      expect(h.calls.setTokenInformation).not.toHaveBeenCalled()
    })
  })

  it('keeps the existing NULL merged-DACL error while releasing both slots', () => {
    withMemory((h) => {
      h.state.nullOutput = 'dacl'
      expectWin32(failureOf(h.apply), 'SetEntriesInAclW', abi.ERROR_SUCCESS)
      h.assertRemaining()
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.calls.localFree).not.toHaveBeenCalled()
    })
  })

  it('releases both slots without guessing an ACL whose first owner decode failed', () => {
    withMemory((h) => {
      h.state.decodeFailure = 'dacl'
      expect(failureOf(h.apply)).toBe(h.errors.decode)
      h.assertRemaining([{ domain: 'local', bytes: 8 }])
      expect(h.decodes.dacl).toBe(1)
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.calls.localFree).not.toHaveBeenCalled()
      expect(h.calls.setTokenInformation).not.toHaveBeenCalled()
    })
  })

  it.each(['allocate', 'pack'] as const)('reclaims the merged ACL when preparing its apply buffer fails during %s', (stage) => {
    withMemory((h) => {
      if (stage === 'allocate') {
        const allocate = Buffer.alloc.bind(Buffer)
        vi.spyOn(Buffer, 'alloc').mockImplementation((size, fill, encoding) => {
          if (h.counts.localAllocated > 0 && size === 8) throw h.errors.operation
          return allocate(size, fill, encoding)
        })
      } else {
        const merge = h.calls.setEntriesInAclW.getMockImplementation()
        if (merge === undefined) throw new Error('missing ACL merge fixture')
        h.calls.setEntriesInAclW.mockImplementation((...args) => {
          const result = merge(...args)
          vi.spyOn(Buffer.prototype, 'writeBigUInt64LE').mockImplementation(() => { throw h.errors.operation })
          return result
        })
      }
      expect(failureOf(h.apply)).toBe(h.errors.operation)
      h.assertRemaining()
      expect(h.counts.localAllocated).toBe(1)
      expect(h.counts.localFreed).toBe(1)
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.calls.setTokenInformation).not.toHaveBeenCalled()
    })
  })

  it.each(['return', 'throw'] as const)('reclaims the merged ACL and both slots when SetTokenInformation fails by %s', (mode) => {
    withMemory((h) => {
      if (mode === 'return') h.calls.setTokenInformation.mockReturnValue(0)
      else h.calls.setTokenInformation.mockImplementation(() => { throw h.errors.operation })
      h.state.cleanupLastError = 99
      const failure = failureOf(h.apply)
      if (mode === 'return') expectWin32(failure, 'SetTokenInformation', 87)
      else expect(failure).toBe(h.errors.operation)
      expect(h.state.lastError).toBe(99)
      h.assertRemaining()
      expect(h.counts.localFreed).toBe(1)
      expect(h.counts.koffiFreed).toBe(2)
    })
  })

  it.each(['return', 'throw'] as const)('reports LocalFree %s failure after successful apply and still frees both slots', (mode) => {
    withMemory((h) => {
      h.state.localFreeFailure = mode
      const failure = failureOf(h.apply)
      if (mode === 'return') expectWin32(failure, 'LocalFree')
      else expect(failure).toBe(h.errors.cleanup)
      h.assertRemaining([{ domain: 'local', bytes: 8 }])
      expect(h.calls.localFree).toHaveBeenCalledTimes(1)
      expect(h.counts.koffiFreed).toBe(2)
      expect(h.calls.setTokenInformation).toHaveBeenCalledTimes(1)
    })
  })

  it.each(['return', 'throw'] as const)('keeps the apply error when LocalFree also fails by %s', (mode) => {
    withMemory((h) => {
      h.calls.setTokenInformation.mockReturnValue(0)
      h.state.localFreeFailure = mode
      h.state.cleanupLastError = 99
      expectWin32(failureOf(h.apply), 'SetTokenInformation', 87)
      expect(h.state.lastError).toBe(99)
      h.assertRemaining([{ domain: 'local', bytes: 8 }])
      expect(h.calls.localFree).toHaveBeenCalledTimes(1)
      expect(h.counts.koffiFreed).toBe(2)
    })
  })

  it.each([1, 2])('continues cleanup when default-DACL scratch free %i throws', (freeFailure) => {
    withMemory((h) => {
      h.state.freeFailure = freeFailure
      expect(failureOf(h.apply)).toBe(h.errors.cleanup)
      h.assertRemaining(h.failedFrees)
      expect(h.failedFrees).toHaveLength(1)
      expect(h.counts.freeAttempts).toBe(2)
      expect(h.counts.koffiFreed).toBe(1)
      expect(h.counts.localFreed).toBe(1)
    })
  })

  it('keeps the operation error when freeing a temporary record also throws', () => {
    withMemory((h) => {
      h.calls.setTokenInformation.mockImplementation(() => { throw h.errors.operation })
      h.state.freeFailure = 1
      expect(failureOf(h.apply)).toBe(h.errors.operation)
      h.assertRemaining(h.failedFrees)
      expect(h.counts.freeAttempts).toBe(2)
      expect(h.counts.localFreed).toBe(1)
    })
  })
})
