/** Private backup DACLs and effective DACL restoration, using typed native API fixtures. */

import { toNamespacedPath } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsVersion } from '@deepseek-ai/dsh-fs'

function securityFixture(pointerBytes = 8) {
  const state = {
    pointerBytes, token: 2n, stringPointer: 4n, descriptorPointer: 5n, daclPointer: 6n,
    file: 7n as bigint | null, lastError: 5, probeError: 122, probeSuccess: false, tokenBytes: 48,
    sid: 'S-1-5-21-100-200-300-1001' as string | number, attributes: 0x10, daclPresent: 1,
    freeResult: null as bigint | null, securityError: 0, failures: new Set<string>(),
    readError: 0, readPointer: 8n, descriptorBytes: Uint8Array.from({ length: 32 }, (_, index) => index), descriptorLength: 32,
    sourceSize: 8195n, sourceChanged: 133000000000004567n,
    afterRead: undefined as (() => void) | undefined,
    closed: [] as bigint[], freed: [] as bigint[], sddl: [] as string[],
    opened: [] as { path: string; access: number; share: number; flags: number }[],
    applied: [] as { handle: bigint; flags: number; dacl: bigint | null }[],
    inspected: [] as (Buffer | bigint)[],
  }
  function pointer(output: Buffer, value: bigint) {
    if (state.pointerBytes === 4) output.writeUInt32LE(Number(value))
    else output.writeBigUInt64LE(value)
  }
  const api = {
    GetCurrentProcess(): bigint { return 1n },
    OpenProcessToken(process: bigint, access: number, output: Buffer): number {
      expect([process, access]).toEqual([1n, 8])
      if (state.failures.has('token')) return 0
      pointer(output, state.token)
      return 1
    },
    GetTokenInformation(token: bigint, kind: number, output: Buffer | null, length: number, needed: Buffer): number {
      expect([token, kind]).toEqual([2n, 1])
      needed.writeUInt32LE(state.tokenBytes)
      if (!output) {
        expect(length).toBe(0)
        state.lastError = state.probeError
        return Number(state.probeSuccess)
      }
      state.lastError = 5
      expect(length).toBe(state.tokenBytes)
      if (state.failures.has('token-user')) return 0
      pointer(output, 3n)
      return 1
    },
    ConvertSidToStringSidW(sid: bigint, output: Buffer): number {
      expect(sid).toBe(3n)
      if (state.failures.has('sid')) return 0
      pointer(output, state.stringPointer)
      return 1
    },
    ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl: string, revision: number, output: Buffer, length: null): number {
      expect([revision, length]).toEqual([1, null])
      state.sddl.push(sddl)
      if (state.failures.has('descriptor')) return 0
      pointer(output, state.descriptorPointer)
      return 1
    },
    GetSecurityDescriptorDacl(descriptor: Buffer | bigint, present: Buffer, dacl: Buffer, defaulted: Buffer): number {
      expect(defaulted.length).toBe(4)
      state.inspected.push(descriptor)
      if (state.failures.has('dacl')) return 0
      present.writeUInt32LE(state.daclPresent)
      pointer(dacl, state.daclPointer)
      return 1
    },
    CreateFileW(path: string, access: number, share: number, security: null,
      disposition: number, flags: number, template: null): bigint | null {
      expect([security, disposition, template]).toEqual([null, 3, null])
      state.opened.push({ path, access, share, flags })
      return state.file
    },
    GetFileInformationByHandleEx(handle: bigint, kind: number, output: Buffer, length: number): number {
      expect([handle, length]).toEqual([7n, output.length])
      if (state.failures.has('attributes')) return 0
      if (kind === 9) output.writeUInt32LE(state.attributes)
      else if (kind === 0) {
        output.writeBigInt64LE(133000000000000123n, 16)
        output.writeBigInt64LE(state.sourceChanged, 24)
      } else if (kind === 1) output.writeBigInt64LE(state.sourceSize, 8)
      else throw new Error(`unexpected information class ${kind}`)
      return 1
    },
    GetFileInformationByHandle(handle: bigint, output: Buffer): number {
      expect(handle).toBe(7n)
      output.writeUInt32LE(9, 28)
      output.writeUInt32LE(1, 44)
      output.writeUInt32LE(2, 48)
      return 1
    },
    GetSecurityInfo(handle: bigint, type: number, information: number, owner: null,
      group: null, dacl: null, sacl: null, descriptor: Buffer): number {
      expect([handle, type, information, owner, group, dacl, sacl]).toEqual([7n, 1, 4, null, null, null, null])
      pointer(descriptor, state.readPointer)
      state.afterRead?.()
      return state.readError
    },
    GetSecurityDescriptorLength(descriptor: bigint): number {
      expect(descriptor).toBe(8n)
      return state.descriptorLength
    },
    SetSecurityInfo(handle: bigint, type: number, flags: number, owner: null, group: null, dacl: bigint | null, sacl: null): number {
      expect([type, owner, group, sacl]).toEqual([1, null, null, null])
      state.applied.push({ handle, flags, dacl })
      return state.securityError
    },
    CloseHandle(handle: bigint): number {
      state.closed.push(handle)
      return Number(!state.failures.has(`close:${handle}`))
    },
    LocalFree(allocation: bigint): bigint | null {
      state.freed.push(allocation)
      if (allocation === 8n) state.descriptorBytes.fill(0)
      return state.freeResult
    },
    GetLastError(): number { return state.lastError },
  }
  const load = vi.fn(() => ({
    func(declaration: string) {
      if (declaration.includes('GetCurrentProcess')) return api.GetCurrentProcess.bind(api)
      if (declaration.includes('OpenProcessToken')) return api.OpenProcessToken.bind(api)
      if (declaration.includes('GetTokenInformation')) return api.GetTokenInformation.bind(api)
      if (declaration.includes('ConvertSidToStringSidW')) return api.ConvertSidToStringSidW.bind(api)
      if (declaration.includes('ConvertStringSecurityDescriptorToSecurityDescriptorW')) return api.ConvertStringSecurityDescriptorToSecurityDescriptorW.bind(api)
      if (declaration.includes('GetSecurityDescriptorDacl')) return api.GetSecurityDescriptorDacl.bind(api)
      if (declaration.includes('CreateFileW')) return api.CreateFileW.bind(api)
      if (declaration.includes('GetFileInformationByHandleEx')) return api.GetFileInformationByHandleEx.bind(api)
      if (declaration.includes('GetFileInformationByHandle')) return api.GetFileInformationByHandle.bind(api)
      if (declaration.includes('GetSecurityInfo(')) return api.GetSecurityInfo.bind(api)
      if (declaration.includes('GetSecurityDescriptorLength')) return api.GetSecurityDescriptorLength.bind(api)
      if (declaration.includes('SetSecurityInfo')) return api.SetSecurityInfo.bind(api)
      if (declaration.includes('CloseHandle')) return api.CloseHandle.bind(api)
      if (declaration.includes('LocalFree')) return api.LocalFree.bind(api)
      if (declaration.includes('GetLastError')) return api.GetLastError.bind(api)
      throw new Error(`unexpected declaration ${declaration}`)
    },
  }))
  return { state, api, load, view: vi.fn((address: bigint, length: number) => {
    expect([address, length]).toEqual([8n, state.descriptorBytes.length])
    return state.descriptorBytes.buffer
  }), decode: vi.fn((address: bigint, type: string) => {
    expect([address, type]).toEqual([4n, 'str16'])
    return state.sid
  }) }
}

async function backend(fixture = securityFixture()) {
  vi.resetModules()
  vi.doMock('koffi', () => ({ default: { load: fixture.load, sizeof: () => fixture.state.pointerBytes, decode: fixture.decode, view: fixture.view } }))
  const { createReFsSecurityBackend } = await import('../src/refs-security.ts')
  return { ...fixture, factory: createReFsSecurityBackend, backend: createReFsSecurityBackend() }
}

afterEach(() => { vi.doUnmock('koffi'); vi.resetModules() })

describe('Windows private snapshot security', () => {
  it('copies the version-bound source DACL into owned memory before freeing the native descriptor', async () => {
    const f = await backend()
    f.state.attributes = 0
    const original = Buffer.from(f.state.descriptorBytes)
    const version = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    const descriptor = await f.backend.readDacl('source', version)
    expect(descriptor).toEqual(original)
    expect(f.state.descriptorBytes).toEqual(new Uint8Array(32))
    expect(f.state.opened).toEqual([{ path: toNamespacedPath('source'), access: 0x20080, share: 1, flags: 0x2200000 }])
    expect(f.state.closed).toEqual([7n])
    expect(f.state.freed).toEqual([8n])
    expect(f.state.applied).toEqual([])
  })

  it.each([false, true])('rejects a changed source before returning its DACL (after read: %s)', async (afterRead) => {
    const f = await backend()
    f.state.attributes = 0
    if (afterRead) f.state.afterRead = () => { f.state.sourceChanged += 1n }
    else f.state.sourceSize += 1n
    const version = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    await expect(f.backend.readDacl('source', version)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(f.state.closed).toEqual([7n])
    expect(f.state.freed).toEqual(afterRead ? [8n] : [])
  })

  it.each([5, 87])('fails closed on GetSecurityInfo error %s', async (error) => {
    const f = await backend()
    f.state.attributes = 0
    f.state.readError = error
    const version = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    await expect(f.backend.readDacl('source', version)).rejects.toMatchObject({ code: error === 5 ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR' })
    expect(f.state.closed).toEqual([7n])
    expect(f.state.freed).toEqual([])
  })

  it.each([0, 1048577])('rejects malformed descriptor length %s without reading native memory', async (length) => {
    const f = await backend()
    f.state.attributes = 0
    f.state.descriptorLength = length
    const version = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    await expect(f.backend.readDacl('source', version)).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: 'invalid Windows security descriptor length' })
    expect(f.view).not.toHaveBeenCalled()
    expect(f.state.closed).toEqual([7n])
    expect(f.state.freed).toEqual([8n])
  })

  it.each([4, 8])('limits the inheritable DACL to the host user and SYSTEM (%s-byte pointers)', async (pointerBytes) => {
    const f = await backend(securityFixture(pointerBytes))
    expect(f.load).not.toHaveBeenCalled()
    await f.backend.protectDirectory('private')
    expect(f.state.sddl).toEqual(['D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-100-200-300-1001)'])
    expect(f.state.opened).toEqual([{ path: toNamespacedPath('private'), access: 0x40080, share: 3, flags: 0x2200000 }])
    expect(f.state.applied).toEqual([{ handle: 7n, flags: 0x80000004, dacl: 6n }])
    expect(f.state.inspected).toEqual([5n])
    expect(f.state.closed).toEqual([7n, 2n])
    expect(f.state.freed).toEqual([5n, 4n])
    await f.backend.protectDirectory('second')
    expect(f.load).toHaveBeenCalledTimes(2)
    await f.factory().protectDirectory('third')
    expect(f.load).toHaveBeenCalledTimes(4)
  })

  it.each([0n, 6n])('restores a saved effective DACL, including a null DACL (%s)', async (dacl) => {
    const f = await backend()
    f.state.attributes = 0
    f.state.daclPointer = dacl
    const descriptor = Uint8Array.from([1, 2, 3, 4])
    await f.backend.restoreDacl('restored', descriptor)
    expect(f.state.inspected).toEqual([Buffer.from(descriptor)])
    expect(f.state.applied).toEqual([{ handle: 7n, flags: 0x80000004, dacl: dacl === 0n ? null : dacl }])
    expect(f.state.sddl).toEqual([])
    expect(f.state.closed).toEqual([7n])
    expect(f.state.freed).toEqual([])
  })

  it.each(['token', 'token-user', 'sid', 'descriptor', 'attributes', 'dacl'])('blocks the mutation when %s fails and releases everything acquired', async (failure) => {
    const f = await backend()
    f.state.failures.add(failure)
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(f.state.applied).toEqual([])
    if (failure !== 'token') expect(f.state.closed).toContain(2n)
    if (failure === 'attributes' || failure === 'dacl') {
      expect(f.state.closed).toEqual([7n, 2n])
      expect(f.state.freed).toEqual([5n, 4n])
    }
  })

  it.each([null, 0n, -1n, 0xffffffffn, 0xffffffffffffffffn])('rejects invalid security target handle %s', async (handle) => {
    const f = await backend()
    f.state.file = handle
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(f.state.closed).toEqual([2n])
    expect(f.state.freed).toEqual([5n, 4n])
  })

  it.each([5, 87])('uses SetSecurityInfo error %s without reading a stale last error', async (code) => {
    const f = await backend()
    f.state.securityError = code
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({
      code: code === 5 ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR',
      cause: { message: `SetSecurityInfo failed with Win32 error ${code}` },
    })
    expect(f.state.closed).toEqual([7n, 2n])
  })

  it.each([0, 0x410])('rejects a non-directory or reparse directory (%s)', async (attributes) => {
    const f = await backend()
    f.state.attributes = attributes
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    expect(f.state.applied).toEqual([])
  })

  it('rejects a directory when restoring a file DACL', async () => {
    const f = await backend()
    await expect(f.backend.restoreDacl('directory', Buffer.alloc(20))).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  })

  it.each(['absent', 'null'])('rejects an %s private directory DACL', async (kind) => {
    const f = await backend()
    if (kind === 'absent') f.state.daclPresent = 0
    else f.state.daclPointer = 0n
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: expect.stringContaining('explicit DACL') as string })
    expect(f.state.applied).toEqual([])
  })

  it.each([0, 11, 65537])('rejects malformed native token-user length %s', async (length) => {
    const f = await backend()
    f.state.tokenBytes = length
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: expect.stringContaining('information size') as string })
    expect(f.state.closed).toEqual([2n])
  })

  it.each([true, false])('rejects an invalid token size probe (unexpected success: %s)', async (success) => {
    const f = await backend()
    f.state.probeSuccess = success
    f.state.probeError = success ? 122 : 5
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ message: expect.stringContaining('GetTokenInformation(size)') as string })
    expect(f.state.closed).toEqual([2n])
  })

  it.each(['token', 'stringPointer', 'descriptorPointer'] as const)('rejects a null %s without freeing unowned addresses', async (field) => {
    const f = await backend()
    f.state[field] = 0n
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    expect(f.state.closed).not.toContain(0n)
    expect(f.state.freed).not.toContain(0n)
  })

  it.each([42, 'not-a-sid'])('rejects an invalid decoded user SID (%s)', async (sid) => {
    const f = await backend()
    f.state.sid = sid
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: expect.stringContaining('token-user SID') as string })
    expect(f.state.freed).toEqual([4n])
    expect(f.state.closed).toEqual([2n])
  })

  it('rejects unsupported pointer widths', async () => {
    const f = await backend(securityFixture(16))
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: 'unsupported Windows pointer width' })
  })

  it('handles a zero pointer from successful LocalFree', async () => {
    const f = await backend()
    f.state.freeResult = 0n
    await f.backend.protectDirectory('private')
    expect(f.state.freed).toEqual([5n, 4n])
  })

  it.each([false, true])('attempts every release when native cleanup fails (primary: %s)', async (primary) => {
    const f = await backend()
    f.state.freeResult = 4n
    f.state.failures.add('close:7').add('close:2')
    if (primary) f.state.failures.add('dacl')
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({
      code: 'FS_IO_ERROR', cause: { errors: expect.arrayContaining([expect.objectContaining({ code: 'FS_PERMISSION_DENIED' }) as Error]) as Error[] },
    })
    expect(f.state.closed).toEqual([7n, 2n])
    expect(f.state.freed).toEqual([5n, 4n])
  })

  it('wraps a thrown release error and still releases later resources', async () => {
    const f = await backend()
    f.api.LocalFree = (pointer) => {
      f.state.freed.push(pointer)
      if (pointer === 5n) throw new Error('native release raised')
      return null
    }
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({
      code: 'FS_IO_ERROR', cause: { errors: [expect.objectContaining({ cause: expect.objectContaining({ message: 'native release raised' }) as Error }) as Error] },
    })
    expect(f.state.freed).toEqual([5n, 4n])
    expect(f.state.closed).toEqual([7n, 2n])
  })

  it('preserves native and loading exceptions as failed protection', async () => {
    const f = await backend()
    f.decode.mockImplementation(() => { throw new Error('native decode raised') })
    await expect(f.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', cause: { message: 'native decode raised' } })
    expect(f.state.freed).toEqual([4n])
    expect(f.state.closed).toEqual([2n])
    const broken = securityFixture()
    broken.load.mockImplementation(() => { throw new Error('library missing') })
    const second = await backend(broken)
    await expect(second.backend.protectDirectory('private')).rejects.toMatchObject({ code: 'FS_IO_ERROR', cause: { message: 'library missing' } })
  })
})
