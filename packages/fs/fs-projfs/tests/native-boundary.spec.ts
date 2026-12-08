/** Native ABI/lifecycle verification using real Koffi layouts and substituted Windows calls. */
import { beforeEach, expect, it, vi } from 'vitest'
import { createProjection, PROJFS_RESULT as result } from '../src/projection.ts'
import { loadProjfsNative } from '../src/native.ts'

const state = vi.hoisted(() => ({
  calls: [] as { name: string; args: unknown[] }[],
  registered: new Map<bigint, (...args: never[]) => number>(),
  callbackTable: {} as Record<string, bigint | null>,
  allocations: new Map<bigint, Buffer>(),
  layouts: new Map<string, number>(),
  nextPointer: 100n,
  directoryAttributes: 0x10,
  fsName: 'NTFS',
  failMkdir: false,
  failMark: false,
  failFeature: false,
  deferStop: false,
  stopCompletion: undefined as (() => void) | undefined,
}))

vi.mock('node:fs/promises', () => ({ readdir: async () => [] }))
vi.mock('koffi', async (original) => {
  const actual = await original<typeof import('koffi')>()
  const koffi = actual.default
  function invoke(name: string, args: unknown[]): unknown {
    state.calls.push({ name, args })
    if (name === 'GetSystemDirectoryW') { (args[0] as Buffer).write('C:\\Windows\\System32', 'utf16le'); return 19 }
    if (name === 'GetLastError') return 183
    if (name === 'CreateFileW') return ++state.nextPointer
    if (name === 'GetFileInformationByHandleEx') { (args[2] as Buffer).writeUInt32LE(state.directoryAttributes); return 1 }
    if (name === 'GetVolumeInformationByHandleW') { (args[6] as Buffer).write(state.fsName, 'utf16le'); return 1 }
    if (name === 'CreateDirectoryW') return state.failMkdir ? 0 : 1
    if (name === 'CloseHandle' || name === 'RemoveDirectoryW') return 1
    if (name === 'PrjMarkDirectoryAsPlaceholder') return state.failMark ? result.denied : result.ok
    if (name === 'PrjFileNameCompare') {
      const [a, b] = args as [string, string]
      return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0
    }
    if (name === 'PrjFileNameMatch') return 1
    if (name === 'PrjAllocateAlignedBuffer') {
      const pointer = ++state.nextPointer
      state.allocations.set(pointer, Buffer.alloc(args[1] as number))
      return pointer
    }
    if (name === 'PrjFreeAlignedBuffer') { state.allocations.delete(args[0] as bigint); return undefined }
    return result.ok
  }
  const lib = {
    func(...spec: unknown[]) {
      const first = spec[0] as string
      const parsed = /\b([A-Za-z0-9_]+)\s*\(/.exec(first)?.[1]
      const name = parsed ?? (first === '__stdcall' ? spec[1] as string : first)
      return Object.assign((...args: unknown[]) => invoke(name, args), {
        async(...args: unknown[]) {
          state.calls.push({ name: `${name}.async`, args })
          const complete = args.at(-1) as (error: unknown, result?: number) => void
          if (name === 'PrjStartVirtualizing') {
            state.callbackTable = args[1] as Record<string, bigint | null>
            ;(args[4] as Buffer).writeBigUInt64LE(900n)
            complete(null, result.ok)
          } else if (name === 'PrjStopVirtualizing') {
            if (state.deferStop) state.stopCompletion = () => { complete(null) }
            else complete(null)
          }
        },
      })
    },
  }
  return { ...actual, default: {
    ...koffi,
    load(path: string) {
      state.calls.push({ name: 'load', args: [path] })
      if (state.failFeature && path.endsWith('ProjectedFSLib.dll')) throw new Error('optional feature missing')
      return lib
    },
    struct(definition: Record<string, import('koffi').TypeObject | string>) {
      const type = koffi.struct(definition)
      state.layouts.set(Object.keys(definition).join(','), koffi.sizeof(type))
      return type
    },
    register(callback: (...args: never[]) => number) {
      const pointer = ++state.nextPointer
      state.registered.set(pointer, callback)
      return pointer
    },
    unregister(pointer: bigint) {
      state.calls.push({ name: 'unregister', args: [pointer] })
      state.registered.delete(pointer)
    },
  } }
})

beforeEach(() => {
  state.calls.length = 0
  state.registered.clear()
  state.allocations.clear()
  state.layouts.clear()
  state.callbackTable = {}
  state.directoryAttributes = 0x10
  state.fsName = 'NTFS'
  state.failMkdir = false
  state.failMark = false
  state.failFeature = false
  state.deferStop = false
  state.stopCompletion = undefined
})

async function fixture() {
  const native = await loadProjfsNative('win32')
  const callbacks = createProjection([{ path: 'report.txt', content: 'immutable' }], {
    maxFileBytes: 1024, maxTotalBytes: 1024, maxEntries: 4, maxEnumerations: 2,
  }, native.names)
  return { native, callbacks }
}

it('loads only the system DLL, verifies x64 structure layouts, registers vetoes, and releases slots only after native stop', async () => {
  const { native, callbacks } = await fixture()
  expect(state.calls.filter(call => call.name === 'load').map(call => call.args[0])).toEqual(['kernel32.dll', 'C:\\Windows\\System32\\ProjectedFSLib.dll'])
  expect(state.layouts.get('IsDirectory,FileSize,CreationTime,LastAccessTime,LastWriteTime,ChangeTime,FileAttributes')).toBe(56)
  expect(state.layouts.get('FileBasicInfo,EaInformation,SecurityInformation,StreamsInformation,VersionInfo,VariableData')).toBe(344)
  expect(state.layouts.get('Size,Flags,NamespaceVirtualizationContext,CommandId,FileId,DataStreamId,FilePathName,VersionInfo,TriggeringProcessId,TriggeringProcessImageFileName,InstanceContext')).toBe(96)
  const mount = await native.start('C:\\data\\projection', callbacks)
  expect(state.registered.size).toBe(7)
  const pinCalls = state.calls.filter(call => call.name === 'CreateFileW')
  expect(pinCalls).toHaveLength(3)
  expect(pinCalls.map(call => call.args[2])).toEqual([3, 3, 3])
  const notify = state.callbackTable.NotificationCallback
  if (notify === undefined || notify === null) throw new Error('Missing native notification registration')
  const callback = state.registered.get(notify)
  if (callback === undefined) throw new Error('Missing callback slot')
  expect(Reflect.apply(callback, undefined, [0n, 0, 0x1000, null, 0n])).toBe(result.denied)
  const startCall = state.calls.find(call => call.name === 'PrjStartVirtualizing.async')
  expect(startCall?.args[3]).toMatchObject({ NotificationMappings: [{ NotificationBitMask: 0x1070, NotificationRoot: '' }] })
  state.deferStop = true
  const stopping = mount.dispose()
  expect(callbacks.query('report.txt')).toBe(result.denied)
  expect(state.registered.size).toBe(7)
  expect(state.calls.filter(call => call.name === 'CloseHandle')).toHaveLength(0)
  state.stopCompletion?.()
  await stopping
  await mount.dispose()
  expect(state.registered.size).toBe(0)
  expect(state.calls.filter(call => call.name === 'PrjStopVirtualizing.async')).toHaveLength(1)
  expect(state.calls.filter(call => call.name === 'CloseHandle')).toHaveLength(3)
  expect(state.calls.some(call => call.name === 'RemoveDirectoryW')).toBe(false)
})

it('cleans callback registrations and directory pins if marking the fresh root fails', async () => {
  const { native, callbacks } = await fixture()
  state.failMark = true
  await expect(native.start('C:\\data\\projection', callbacks)).rejects.toMatchObject({ code: 'PROJFS_NATIVE_FAILURE' })
  expect(state.registered.size).toBe(0)
  expect(state.calls.filter(call => call.name === 'CloseHandle')).toHaveLength(3)
  expect(state.calls.filter(call => call.name === 'RemoveDirectoryW')).toHaveLength(1)
  expect(state.calls.some(call => call.name === 'PrjStartVirtualizing.async')).toBe(false)
  expect(callbacks.query('report.txt')).toBe(result.denied)
})

it('refuses existing roots, reparse ancestors and non-NTFS volumes without starting a namespace', async () => {
  const { native, callbacks } = await fixture()
  state.failMkdir = true
  await expect(native.start('C:\\data\\projection', callbacks)).rejects.toMatchObject({ code: 'PROJFS_NATIVE_FAILURE' })
  expect(state.calls.some(call => call.name === 'RemoveDirectoryW')).toBe(false)
  state.failMkdir = false
  state.directoryAttributes = 0x410
  await expect(native.start('C:\\data\\projection', callbacks)).rejects.toMatchObject({ code: 'PROJFS_CONFIGURATION' })
  state.directoryAttributes = 0x10
  state.fsName = 'ReFS'
  await expect(native.start('C:\\data\\projection', callbacks)).rejects.toMatchObject({ code: 'PROJFS_UNAVAILABLE' })
  expect(state.calls.some(call => call.name === 'PrjStartVirtualizing.async')).toBe(false)
})

it('reports an unavailable component before touching directories and rejects unsupported hosts', async () => {
  state.failFeature = true
  await expect(loadProjfsNative('win32')).rejects.toMatchObject({ code: 'PROJFS_UNAVAILABLE' })
  await expect(loadProjfsNative('linux')).rejects.toMatchObject({ code: 'PROJFS_UNAVAILABLE' })
  expect(state.calls.some(call => call.name === 'CreateDirectoryW')).toBe(false)
})
