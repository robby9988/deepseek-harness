import koffi from 'koffi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  drainPipe,
  spawnInheritedJobProcess,
  spawnPipedProcess,
  waitForProcessExit,
} from '../src/index.ts'
import * as ffi from '../src/ffi.ts'
import { processInformationType } from '../src/ffi.ts'
import * as koffiLoader from '../src/koffi.ts'
import type { NativePtr, Win32ProcessBindings } from '../src/ffi.ts'

vi.mock('../src/ffi.ts', { spy: true })
vi.mock('../src/koffi.ts', { spy: true })

const PVOID = koffi.pointer('void')

function unexpectedBindings(): Win32ProcessBindings {
  const unexpected = (): never => { throw new Error('Unexpected Win32 binding call') }
  return {
    closeHandle: unexpected,
    getLastError: unexpected,
    getFileType: unexpected,
    uvGetOsfhandle: unexpected,
    formatMessageW: unexpected,
    createPipe: unexpected,
    setHandleInformation: unexpected,
    createProcessAsUserW: unexpected,
    readFile: unexpected,
    peekNamedPipe: unexpected,
    waitForSingleObject: unexpected,
    getExitCodeProcess: unexpected,
    createJobObjectW: unexpected,
    setInformationJobObject: unexpected,
    assignProcessToJobObject: unexpected,
    resumeThread: unexpected,
    terminateProcess: unexpected,
    getStdHandle: unexpected,
  }
}

beforeEach(() => {
  vi.mocked(koffiLoader.requireKoffi).mockReturnValue(koffi)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('spawnInheritedJobProcess allocation cleanup', () => {
  it('frees startup info when process-info allocation throws', () => {
    const api = {
      createJobObjectW: vi.fn(() => 50n),
      setInformationJobObject: vi.fn(() => 1),
      getStdHandle: vi.fn((selector: number) => BigInt(100 - selector)),
      setHandleInformation: vi.fn(() => 1),
      closeHandle: vi.fn(() => 1),
      getLastError: vi.fn(() => 5),
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    const free = vi.spyOn(koffi, 'free')
    vi.mocked(ffi.allocProcessInfo).mockImplementationOnce(() => { throw new Error('process-info allocation failed') })
    expect(() => spawnInheritedJobProcess(api, {
      command: 'cmd.exe',
      args: [],
      cwd: 'C:\\',
      token: 70n as NativePtr,
    })).toThrow('process-info allocation failed')
    expect(free).toHaveBeenCalledOnce()
  })

  it('frees process info after a successful inherited spawn', () => {
    const api: Win32ProcessBindings = {
      ...unexpectedBindings(),
      createJobObjectW: vi.fn(() => 50n as NativePtr),
      setInformationJobObject: vi.fn(() => 1),
      getStdHandle: vi.fn((selector: number) => BigInt(100 - selector) as NativePtr),
      setHandleInformation: vi.fn(() => 1),
      createProcessAsUserW: vi.fn<Win32ProcessBindings['createProcessAsUserW']>((_token, _app, _line, _pa, _ta, _inherit, _flags, _env, _cwd, _startup, info) => {
        koffi.encode(info, processInformationType(), {
          hProcess: 60n,
          hThread: 61n,
          dwProcessId: 1234,
          dwThreadId: 5678,
        })
        return 1
      }),
      assignProcessToJobObject: vi.fn(() => 1),
      resumeThread: vi.fn(() => 1),
      closeHandle: vi.fn(() => 1),
      getLastError: vi.fn(() => 5),
      formatMessageW: vi.fn(() => 0),
    }
    const free = vi.spyOn(koffi, 'free')
    expect(spawnInheritedJobProcess(api, {
      command: 'cmd.exe',
      args: [],
      cwd: 'C:\\',
      token: 70n as NativePtr,
    })).toEqual({ pid: 1234, process: 60n, job: 50n })
    expect(free).toHaveBeenCalledTimes(2)
  })
})

describe('shared process allocation cleanup', () => {
  it('attempts both pipe-slot frees and closes decoded handles when one free throws', () => {
    let nextHandle = 10n
    const closeHandle = vi.fn(() => 1)
    const api: Win32ProcessBindings = {
      ...unexpectedBindings(),
      createPipe: vi.fn((readSlot: NativePtr, writeSlot: NativePtr) => {
        koffi.encode(readSlot, PVOID, nextHandle++)
        koffi.encode(writeSlot, PVOID, nextHandle++)
        return 1
      }),
      closeHandle,
    }
    const nativeFree = koffi.free
    const cleanupError = new Error('pipe slot free failed')
    const free = vi.spyOn(koffi, 'free').mockImplementation((pointer) => {
      nativeFree(pointer)
      if (free.mock.calls.length === 1) throw cleanupError
    })
    expect(() => spawnPipedProcess(api, {
      command: 'cmd.exe',
      args: [],
      cwd: 'C:\\',
      token: 70n as NativePtr,
    })).toThrow(cleanupError)
    expect(free).toHaveBeenCalledTimes(2)
    expect(closeHandle).toHaveBeenCalledTimes(2)
    expect(closeHandle).toHaveBeenNthCalledWith(1, 10n)
    expect(closeHandle).toHaveBeenNthCalledWith(2, 11n)
  })

  it('frees pipe slots and process structs after a successful piped spawn', () => {
    let nextHandle = 10n
    const api = {
      createPipe: vi.fn((readSlot: NativePtr, writeSlot: NativePtr) => {
        koffi.encode(readSlot, PVOID, nextHandle++)
        koffi.encode(writeSlot, PVOID, nextHandle++)
        return 1
      }),
      setHandleInformation: vi.fn(() => 1),
      createProcessAsUserW: vi.fn((_token, _app, _line, _pa, _ta, _inherit, _flags, _env, _cwd, _startup, info) => {
        koffi.encode(info, processInformationType(), {
          hProcess: 60n,
          hThread: 61n,
          dwProcessId: 1234,
          dwThreadId: 5678,
        })
        return 1
      }),
      closeHandle: vi.fn(() => 1),
      getLastError: vi.fn(() => 5),
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    const free = vi.spyOn(koffi, 'free')
    expect(spawnPipedProcess(api, {
      command: 'cmd.exe',
      args: [],
      cwd: 'C:\\',
      token: 70n as NativePtr,
    })).toMatchObject({ pid: 1234, process: 60n })
    expect(free).toHaveBeenCalledTimes(8)
  })

  it('reuses one drain count slot and frees it at EOF', async () => {
    let peeks = 0
    const api = {
      peekNamedPipe: vi.fn((_pipe, _buffer, _size, _read, totalAvail: NativePtr) => {
        peeks += 1
        if (peeks > 1) return 0
        koffi.encode(totalAvail, 'uint32', 1)
        return 1
      }),
      readFile: vi.fn((_file, buffer: Buffer, _count, readSlot: NativePtr) => {
        buffer[0] = 0x61
        koffi.encode(readSlot, 'uint32', 1)
        return 1
      }),
      getLastError: vi.fn(() => 109),
      closeHandle: vi.fn(() => 1),
    } as unknown as Win32ProcessBindings
    const alloc = vi.spyOn(koffi, 'alloc')
    const free = vi.spyOn(koffi, 'free')
    await expect(drainPipe(api, 70n as NativePtr)).resolves.toEqual(Buffer.from('a'))
    expect(alloc).toHaveBeenCalledOnce()
    expect(free).toHaveBeenCalledOnce()
  })

  it('frees the exit-code slot after reading a process result', () => {
    const api = {
      waitForSingleObject: vi.fn(() => 0),
      getExitCodeProcess: vi.fn((_process, exitCode: NativePtr) => {
        koffi.encode(exitCode, 'uint32', 42)
        return 1
      }),
      closeHandle: vi.fn(() => 1),
    } as unknown as Win32ProcessBindings
    const free = vi.spyOn(koffi, 'free')
    expect(waitForProcessExit(api, 60n as NativePtr)).toBe(42)
    expect(free).toHaveBeenCalledOnce()
  })

  it('attempts process handle closure when freeing the exit-code slot throws', () => {
    const closeHandle = vi.fn(() => 1)
    const api: Win32ProcessBindings = {
      ...unexpectedBindings(),
      waitForSingleObject: vi.fn(() => 0),
      getExitCodeProcess: vi.fn<Win32ProcessBindings['getExitCodeProcess']>((_process, exitCode) => {
        koffi.encode(exitCode, 'uint32', 42)
        return 1
      }),
      closeHandle,
    }
    const nativeFree = koffi.free
    const cleanupError = new Error('native free failed')
    const free = vi.spyOn(koffi, 'free').mockImplementation((pointer) => {
      nativeFree(pointer)
      throw cleanupError
    })
    expect(() => waitForProcessExit(api, 60n as NativePtr)).toThrow(cleanupError)
    expect(free).toHaveBeenCalledOnce()
    expect(closeHandle).toHaveBeenCalledExactlyOnceWith(60n)
  })
})
