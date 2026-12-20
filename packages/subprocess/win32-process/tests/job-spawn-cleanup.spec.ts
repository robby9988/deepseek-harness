/** Real Koffi records and modeled Win32 handles exercise inherited-spawn cleanup. */
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnInheritedJobProcess, Win32Error } from '../src/index.ts'
import { processInformationType, startupInfoType } from '../src/ffi.ts'
import type { NativePtr, Win32ProcessBindings } from '../src/ffi.ts'
import * as abi from '../src/abi.ts'

// The production lazy loader owns Koffi's CJS object, not its ESM facade.
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')['default']
const nativeAlloc = koffi.alloc
const nativeFree = koffi.free
const nativeDecode = koffi.decode
const nativeEncode = koffi.encode
const bufferAllocIdentity: unknown = Object.getOwnPropertyDescriptor(Buffer, 'alloc')?.value
const bufferWriteIdentity: unknown = Object.getOwnPropertyDescriptor(Buffer.prototype, 'writeUInt32LE')?.value
const PROCESS_INFORMATION = processInformationType()
const STARTUPINFO = startupInfoType()

type AllocationKind = 'startup' | 'process-info' | 'control'
type HandleKind = 'job' | 'process' | 'thread'
type Operation = 'job-create' | 'job-information' | 'stdio' | 'inherit-enable' | 'control-type' | 'create' | 'assign' | 'resume' | 'decode'
type Failure = { mode: 'return' | 'throw'; value?: unknown }
interface Allocation {
  kind: AllocationKind
  bytes: number
  freeAttempts: number
}

const borrowed = {
  stdin: 10n as NativePtr,
  stdout: 11n as NativePtr,
  stderr: 12n as NativePtr,
  control: 17n as NativePtr,
  token: 70n as NativePtr,
}
const owned = {
  job: 100n as NativePtr,
  process: 200n as NativePtr,
  thread: 201n as NativePtr,
}

function withFixture(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const memory = new Map<NativePtr, Allocation>()
  try {
    run(createFixture(memory))
  } finally {
    vi.restoreAllMocks()
    // Ownership assertions precede rescue, including intentionally failed releases.
    for (const pointer of memory.keys()) nativeFree(pointer)
  }
}

function createFixture(memory: Map<NativePtr, Allocation>) {
  const allocations: Allocation[] = []
  const handles = new Map<NativePtr, HandleKind>()
  const acquiredHandles = new Set<NativePtr>()
  const closeAttempts: NativePtr[] = []
  const enabledHandles: NativePtr[] = []
  const restoreAttempts: NativePtr[] = []
  const invalidReleases: string[] = []
  const events: string[] = []
  const failures = new Map<Operation, Failure>()
  const freeFailures = new Map<AllocationKind, unknown>()
  const closeFailures = new Map<HandleKind, Failure>()
  const restoreFailures = new Map<NativePtr, Failure>()
  const closeThrowsAfterRelease = new Set<HandleKind>()
  const operationError = new Error('native spawn operation failed')
  const cleanupError = new Error('native cleanup failed')
  const state: {
    lastError: number
    assigned: boolean
    childAlive: boolean
    decodeAttempts: number
    allocationFailure?: AllocationKind
    encodeFailure?: AllocationKind
    nullOutput?: 'process' | 'thread' | 'both'
    createAfterOutputFailure?: { value: unknown }
    terminateFailure?: Failure
    enableFailureHandle: NativePtr
    stdFailureSelector: number
  } = {
    lastError: 87, assigned: false, childAlive: false, decodeAttempts: 0,
    enableFailureHandle: borrowed.stderr, stdFailureSelector: abi.STD_ERROR_HANDLE,
  }

  const fail = (operation: Operation, returnedFailure: number): number | undefined => {
    const failure = failures.get(operation)
    if (failure === undefined) return undefined
    state.lastError = 87
    if (failure.mode === 'throw') throw failure.value
    return returnedFailure
  }

  vi.spyOn(koffi, 'alloc').mockImplementation((type, count) => {
    const kind = type === STARTUPINFO ? 'startup' : type === PROCESS_INFORMATION ? 'process-info' : 'control'
    if (state.allocationFailure === kind) throw operationError
    const pointer = nativeAlloc(type, count) as NativePtr
    const allocation: Allocation = { kind, bytes: koffi.sizeof(type) * count, freeAttempts: 0 }
    allocations.push(allocation)
    memory.set(pointer, allocation)
    events.push(`allocate:${kind}`)
    return pointer
  })
  vi.spyOn(koffi, 'free').mockImplementation((pointer: NativePtr) => {
    const allocation = memory.get(pointer)
    if (allocation === undefined) {
      invalidReleases.push('native free of a foreign or released pointer')
      throw new Error('invalid native free')
    }
    allocation.freeAttempts += 1
    events.push(`free:${allocation.kind}`)
    if (freeFailures.has(allocation.kind)) throw freeFailures.get(allocation.kind)
    nativeFree(pointer)
    memory.delete(pointer)
  })
  vi.spyOn(koffi, 'encode').mockImplementation((pointer, ...args) => {
    if (state.encodeFailure !== undefined && typeof pointer === 'bigint' && memory.get(pointer as NativePtr)?.kind === state.encodeFailure) {
      throw operationError
    }
    Reflect.apply(nativeEncode, koffi, [pointer, ...args])
  })
  vi.spyOn(koffi, 'decode').mockImplementation((pointer, ...args) => {
    if (typeof pointer === 'bigint' && memory.get(pointer as NativePtr)?.kind === 'process-info') {
      state.decodeAttempts += 1
      events.push('decode:process-info')
      fail('decode', 0)
    }
    const result: unknown = Reflect.apply(nativeDecode, koffi, [pointer, ...args])
    return result
  })

  const mocks = {
    createJobObjectW: vi.fn<Win32ProcessBindings['createJobObjectW']>(() => {
      if (fail('job-create', 0) !== undefined) return 0n as NativePtr
      handles.set(owned.job, 'job')
      acquiredHandles.add(owned.job)
      events.push('create:job')
      return owned.job
    }),
    setInformationJobObject: vi.fn<Win32ProcessBindings['setInformationJobObject']>((job, _class, information) => {
      expect(job).toBe(owned.job)
      expect(information.readUInt32LE(abi.JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET)).toBe(abi.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
      events.push('configure:job')
      return fail('job-information', 0) ?? 1
    }),
    getStdHandle: vi.fn<Win32ProcessBindings['getStdHandle']>((selector) => {
      if (selector === state.stdFailureSelector && fail('stdio', 0) !== undefined) return 0n as NativePtr
      if (selector === abi.STD_INPUT_HANDLE) return borrowed.stdin
      if (selector === abi.STD_OUTPUT_HANDLE) return borrowed.stdout
      return borrowed.stderr
    }),
    setHandleInformation: vi.fn<Win32ProcessBindings['setHandleInformation']>((handle, _mask, flags) => {
      expect(Object.values(borrowed)).toContain(handle)
      events.push(`${flags === 0 ? 'restore' : 'enable'}:${String(handle)}`)
      if (flags === 0) {
        restoreAttempts.push(handle)
        const failure = restoreFailures.get(handle)
        if (failure !== undefined) {
          state.lastError = 99
          if (failure.mode === 'throw') throw failure.value
          return 0
        }
      } else {
        if (handle === state.enableFailureHandle) {
          const failure = fail('inherit-enable', 0)
          if (failure !== undefined) return failure
        }
        enabledHandles.push(handle)
      }
      return 1
    }),
    createProcessAsUserW: vi.fn<Win32ProcessBindings['createProcessAsUserW']>((
      token, _application, _line, _processAttributes, _threadAttributes, inherit, flags, _environment, _cwd, startup, info,
    ) => {
      expect(token).toBe(borrowed.token)
      expect(inherit).toBe(1)
      expect(flags).toBe(abi.CREATE_SUSPENDED)
      expect(memory.get(startup)?.kind).toBe('startup')
      expect(memory.get(info)?.kind).toBe('process-info')
      const fields: unknown = nativeDecode(startup, STARTUPINFO)
      expect(fields).toMatchObject({ hStdInput: borrowed.stdin, hStdOutput: borrowed.stdout, hStdError: borrowed.stderr })
      events.push('create:process')
      const failure = fail('create', 0)
      if (failure !== undefined) return failure
      const process = state.nullOutput === 'process' || state.nullOutput === 'both' ? null : owned.process
      const thread = state.nullOutput === 'thread' || state.nullOutput === 'both' ? null : owned.thread
      if (process !== null) {
        handles.set(process, 'process')
        acquiredHandles.add(process)
      }
      if (thread !== null) {
        handles.set(thread, 'thread')
        acquiredHandles.add(thread)
      }
      state.childAlive = true
      nativeEncode(info, PROCESS_INFORMATION, {
        hProcess: process, hThread: thread, dwProcessId: 1234, dwThreadId: 5678,
      })
      if (state.createAfterOutputFailure !== undefined) throw state.createAfterOutputFailure.value
      return 1
    }),
    assignProcessToJobObject: vi.fn<Win32ProcessBindings['assignProcessToJobObject']>((job, process) => {
      expect(handles.get(job)).toBe('job')
      expect(handles.get(process)).toBe('process')
      events.push('assign:job')
      const failure = fail('assign', 0)
      if (failure !== undefined) return failure
      state.assigned = true
      return 1
    }),
    resumeThread: vi.fn<Win32ProcessBindings['resumeThread']>((thread) => {
      expect(state.assigned).toBe(true)
      expect(handles.get(thread)).toBe('thread')
      events.push('resume:thread')
      return fail('resume', 0xFFFFFFFF) ?? 1
    }),
    terminateProcess: vi.fn<Win32ProcessBindings['terminateProcess']>((process) => {
      expect(handles.get(process)).toBe('process')
      events.push('terminate:process')
      if (state.terminateFailure !== undefined) {
        state.lastError = 99
        if (state.terminateFailure.mode === 'throw') throw state.terminateFailure.value
        return 0
      }
      state.childAlive = false
      return 1
    }),
    closeHandle: vi.fn<Win32ProcessBindings['closeHandle']>((handle) => {
      closeAttempts.push(handle)
      const kind = handles.get(handle)
      if (kind === undefined) {
        invalidReleases.push('handle close of a borrowed or released handle')
        throw new Error('invalid handle close')
      }
      events.push(`close:${kind}`)
      state.lastError = 99
      const failure = closeFailures.get(kind)
      if (failure !== undefined) {
        if (failure.mode === 'throw') throw failure.value
        return 0
      }
      handles.delete(handle)
      if (kind === 'job' && state.assigned) state.childAlive = false
      if (closeThrowsAfterRelease.has(kind)) throw cleanupError
      return 1
    }),
    getLastError: vi.fn<Win32ProcessBindings['getLastError']>(() => state.lastError),
    formatMessageW: vi.fn<Win32ProcessBindings['formatMessageW']>(() => 0),
    getFileType: vi.fn<Win32ProcessBindings['getFileType']>(() => fail('control-type', 0) ?? 3),
    uvGetOsfhandle: vi.fn<Win32ProcessBindings['uvGetOsfhandle']>(() => borrowed.control),
  }
  const bindings: Partial<Win32ProcessBindings> = mocks
  const api = bindings as Win32ProcessBindings
  return {
    api, mocks, memory, allocations, handles, acquiredHandles, closeAttempts, enabledHandles, restoreAttempts,
    invalidReleases, events, failures, freeFailures, closeFailures, restoreFailures, closeThrowsAfterRelease,
    operationError, cleanupError, state,
  }
}

function attempt(fixture: ReturnType<typeof createFixture>, control = false) {
  try {
    const value = spawnInheritedJobProcess(fixture.api, {
      command: 'probe.exe', args: ['--probe'], cwd: 'C:\\', token: borrowed.token,
      ...control ? { controlFileDescriptor: 7 as const } : {},
    })
    return { status: 'returned' as const, value }
  } catch (reason) {
    return { status: 'threw' as const, reason }
  }
}

function expectFailure(fixture: ReturnType<typeof createFixture>, expected: unknown, control = false): void {
  const outcome = attempt(fixture, control)
  expect(outcome.status).toBe('threw')
  if (outcome.status !== 'threw') throw new Error('The spawn unexpectedly succeeded')
  expect(outcome.reason).toBe(expected)
}

function expectWin32Failure(fixture: ReturnType<typeof createFixture>, api: string, control = false): void {
  const outcome = attempt(fixture, control)
  expect(outcome.status).toBe('threw')
  if (outcome.status !== 'threw') throw new Error('The spawn unexpectedly succeeded')
  expect(outcome.reason).toBeInstanceOf(Win32Error)
  expect(outcome.reason).toMatchObject({ api, win32Code: 87 })
}

function expectReleased(
  fixture: ReturnType<typeof createFixture>,
  exceptions: { unknownChildHandles?: boolean; liveMemory?: AllocationKind[]; liveHandles?: NativePtr[] } = {},
): void {
  expect([...fixture.memory.values()].map(allocation => allocation.kind).sort()).toEqual((exceptions.liveMemory ?? []).toSorted())
  expect(fixture.allocations.every(allocation => allocation.freeAttempts === 1)).toBe(true)
  expect(fixture.invalidReleases).toEqual([])
  const unknown = exceptions.unknownChildHandles === true ? [owned.process, owned.thread] : []
  expect([...fixture.handles.keys()]).toEqual(exceptions.liveHandles ?? unknown)
  for (const handle of fixture.acquiredHandles) {
    expect(fixture.closeAttempts.filter(closed => closed === handle)).toHaveLength(unknown.includes(handle) ? 0 : 1)
  }
  expect(fixture.restoreAttempts).toEqual(fixture.enabledHandles)
  for (const handle of Object.values(borrowed)) expect(fixture.closeAttempts).not.toContain(handle)
}

afterEach(() => {
  expect(koffi.alloc).toBe(nativeAlloc)
  expect(koffi.free).toBe(nativeFree)
  expect(koffi.decode).toBe(nativeDecode)
  expect(koffi.encode).toBe(nativeEncode)
  expect(Object.getOwnPropertyDescriptor(Buffer, 'alloc')?.value).toBe(bufferAllocIdentity)
  expect(Object.getOwnPropertyDescriptor(Buffer.prototype, 'writeUInt32LE')?.value).toBe(bufferWriteIdentity)
})

describe('inherited Job spawn exception cleanup', () => {
  it('closes the acquired Job when setting its limits throws', () => {
    withFixture((fixture) => {
      fixture.failures.set('job-information', { mode: 'throw', value: fixture.operationError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture)
      expect(fixture.mocks.createProcessAsUserW).not.toHaveBeenCalled()
    })
  })

  it('terminates the unassigned child and closes all known handles when Job assignment throws', () => {
    withFixture((fixture) => {
      fixture.failures.set('assign', { mode: 'throw', value: fixture.operationError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
      expect(fixture.state.childAlive).toBe(false)
      expect(fixture.mocks.resumeThread).not.toHaveBeenCalled()
    })
  })

  it('closes the assigned child and Job when resuming the thread throws', () => {
    withFixture((fixture) => {
      fixture.failures.set('resume', { mode: 'throw', value: fixture.operationError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture)
      expect(fixture.state.childAlive).toBe(false)
    })
  })

  it('releases the Job and records without guessing child handles after the first decode fails', () => {
    withFixture((fixture) => {
      fixture.failures.set('decode', { mode: 'throw', value: fixture.operationError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture, { unknownChildHandles: true })
      expect(fixture.state.decodeAttempts).toBe(1)
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
    })
  })
})

describe('inherited Job spawn ownership', () => {
  it.each([false, true])('transfers only the resumed process and Job with control=%s', (control) => {
    withFixture((fixture) => {
      expect(attempt(fixture, control)).toEqual({
        status: 'returned', value: { pid: 1234, process: owned.process, job: owned.job },
      })
      expect(fixture.allocations).toHaveLength(control ? 3 : 2)
      expect(fixture.allocations.every(allocation => allocation.freeAttempts === 1)).toBe(true)
      expect(fixture.memory.size).toBe(0)
      expect([...fixture.handles.keys()]).toEqual([owned.job, owned.process])
      expect(fixture.closeAttempts).toEqual([owned.thread])
      expect(fixture.restoreAttempts).toEqual(fixture.enabledHandles)
      expect(fixture.enabledHandles).toEqual(control
        ? [borrowed.stdin, borrowed.stdout, borrowed.stderr, borrowed.control]
        : [borrowed.stdin, borrowed.stdout, borrowed.stderr])
      const milestones = fixture.events.filter(event => [
        'configure:job', 'create:process', 'decode:process-info', 'assign:job', 'resume:thread', 'close:thread',
      ].includes(event))
      expect(milestones).toEqual([
        'configure:job', 'create:process', 'decode:process-info', 'assign:job', 'resume:thread', 'close:thread',
      ])
      for (const event of fixture.events.filter(entry => entry.startsWith('free:') || entry.startsWith('restore:'))) {
        expect(fixture.events.indexOf(event)).toBeLessThan(fixture.events.indexOf('assign:job'))
      }
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
      expect(fixture.invalidReleases).toEqual([])
      fixture.mocks.closeHandle(owned.process)
      fixture.mocks.closeHandle(owned.job)
      expect(fixture.handles.size).toBe(0)
      expect(fixture.state.childAlive).toBe(false)
    })
  })

  it.each(['allocate', 'pack'] as const)('releases the Job when its information Buffer cannot %s', (stage) => {
    withFixture((fixture) => {
      if (stage === 'allocate') vi.spyOn(Buffer, 'alloc').mockImplementationOnce(() => { throw fixture.operationError })
      else vi.spyOn(Buffer.prototype, 'writeUInt32LE').mockImplementationOnce(() => { throw fixture.operationError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture)
      expect(fixture.mocks.setInformationJobObject).not.toHaveBeenCalled()
    })
  })

  it.each(['return', 'throw'] as const)('does not guess a Job owner after CreateJobObjectW %s failure', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('job-create', { mode, value: fixture.operationError })
      if (mode === 'throw') expectFailure(fixture, fixture.operationError)
      else expectWin32Failure(fixture, 'CreateJobObjectW')
      expectReleased(fixture)
      expect(fixture.mocks.closeHandle).not.toHaveBeenCalled()
      expect(fixture.mocks.setInformationJobObject).not.toHaveBeenCalled()
    })
  })

  it.each(['return', 'throw'] as const)('retains the Job configuration code when closing the Job has a %s failure', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('job-information', { mode: 'return' })
      fixture.closeFailures.set('job', { mode, value: fixture.cleanupError })
      expectWin32Failure(fixture, 'SetInformationJobObject')
      expectReleased(fixture, { liveHandles: [owned.job] })
    })
  })

  it.each(['return', 'throw'] as const)('releases the Job after a standard-handle %s failure', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('stdio', { mode, value: fixture.operationError })
      if (mode === 'throw') expectFailure(fixture, fixture.operationError)
      else expectWin32Failure(fixture, 'GetStdHandle')
      expectReleased(fixture)
      expect(fixture.enabledHandles).toEqual([])
    })
  })

  it.each(['return', 'throw'] as const)('restores earlier inheritance changes after enabling stderr has a %s failure', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('inherit-enable', { mode, value: fixture.operationError })
      if (mode === 'throw') expectFailure(fixture, fixture.operationError)
      else expectWin32Failure(fixture, 'SetHandleInformation')
      expectReleased(fixture)
      expect(fixture.restoreAttempts).toEqual([borrowed.stdin, borrowed.stdout])
      expect(fixture.mocks.createProcessAsUserW).not.toHaveBeenCalled()
    })
  })

  it.each(['control', 'startup', 'process-info'] as const)('releases preceding records and the Job when %s allocation throws', (kind) => {
    withFixture((fixture) => {
      fixture.state.allocationFailure = kind
      expectFailure(fixture, fixture.operationError, true)
      expectReleased(fixture)
      expect(fixture.mocks.createProcessAsUserW).not.toHaveBeenCalled()
    })
  })

  it.each(['control', 'startup'] as const)('releases the allocated %s record when packing throws', (kind) => {
    withFixture((fixture) => {
      fixture.state.encodeFailure = kind
      expectFailure(fixture, fixture.operationError, true)
      expectReleased(fixture)
      expect(fixture.mocks.createProcessAsUserW).not.toHaveBeenCalled()
    })
  })

  it('restores every enabled inherited handle when control descriptor inspection throws', () => {
    withFixture((fixture) => {
      fixture.failures.set('control-type', { mode: 'throw', value: fixture.operationError })
      expectFailure(fixture, fixture.operationError, true)
      expectReleased(fixture)
      expect(fixture.restoreAttempts).toEqual([borrowed.stdin, borrowed.stdout, borrowed.stderr, borrowed.control])
    })
  })

  it.each(['return', 'throw'] as const)('releases records and the Job when CreateProcessAsUserW has a %s failure', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('create', { mode, value: fixture.operationError })
      if (mode === 'throw') expectFailure(fixture, fixture.operationError, true)
      else expectWin32Failure(fixture, 'CreateProcessAsUserW', true)
      expectReleased(fixture)
      expect(fixture.state.decodeAttempts).toBe(0)
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
    })
  })

  it('does not infer child owners when CreateProcess writes output then throws without reporting success', () => {
    withFixture((fixture) => {
      fixture.state.createAfterOutputFailure = { value: fixture.operationError }
      expectFailure(fixture, fixture.operationError, true)
      expectReleased(fixture, { unknownChildHandles: true })
      expect(fixture.state.decodeAttempts).toBe(0)
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
      expect(fixture.state.childAlive).toBe(true)
    })
  })

  it.each([
    ['assign', 'AssignProcessToJobObject'],
    ['resume', 'ResumeThread'],
  ] as const)('retains the %s return-code error after rollback changes last error', (operation, api) => {
    withFixture((fixture) => {
      fixture.failures.set(operation, { mode: 'return' })
      expectWin32Failure(fixture, api)
      expectReleased(fixture)
      expect(fixture.state.lastError).toBe(99)
      expect(fixture.state.childAlive).toBe(false)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledTimes(operation === 'assign' ? 1 : 0)
    })
  })

  it.each(['process', 'thread', 'both'] as const)('cleans only known owners when %s output is null', (missing) => {
    withFixture((fixture) => {
      fixture.state.nullOutput = missing
      const outcome = attempt(fixture)
      expect(outcome.status).toBe('threw')
      if (outcome.status !== 'threw') throw new Error('Null child handles were accepted')
      expect(outcome.reason).toBeInstanceOf(Error)
      expect(outcome.reason).toHaveProperty('message', expect.stringContaining('null process/thread handles'))
      expectReleased(fixture)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledTimes(missing === 'thread' ? 1 : 0)
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
    })
  })

  it.each(['control', 'startup', 'process-info'] as const)('does not transfer the decoded child when freeing %s throws', (kind) => {
    withFixture((fixture) => {
      fixture.freeFailures.set(kind, fixture.cleanupError)
      expectFailure(fixture, fixture.cleanupError, true)
      expectReleased(fixture, { liveMemory: [kind] })
      expect(fixture.state.decodeAttempts).toBe(1)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
      expect(fixture.mocks.resumeThread).not.toHaveBeenCalled()
    })
  })

  it('treats a cleanup-only undefined throw as a failed transfer', () => {
    withFixture((fixture) => {
      fixture.freeFailures.set('startup', undefined)
      expectFailure(fixture, undefined, true)
      expectReleased(fixture, { liveMemory: ['startup'] })
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
    })
  })

  it('retains the first cleanup error while attempting later inheritance resets', () => {
    withFixture((fixture) => {
      fixture.freeFailures.set('startup', fixture.cleanupError)
      fixture.restoreFailures.set(borrowed.stdin, { mode: 'throw', value: new Error('inheritance reset also failed') })
      expectFailure(fixture, fixture.cleanupError, true)
      expectReleased(fixture, { liveMemory: ['startup'] })
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
    })
  })

  it.each(['stdin', 'stdout', 'stderr', 'control'] as const)('attempts every reset and cleans the child when restoring %s throws', (label) => {
    withFixture((fixture) => {
      fixture.restoreFailures.set(borrowed[label], { mode: 'throw', value: fixture.cleanupError })
      expectFailure(fixture, fixture.cleanupError, true)
      expectReleased(fixture)
      expect(fixture.state.decodeAttempts).toBe(1)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
      expect(fixture.mocks.assignProcessToJobObject).not.toHaveBeenCalled()
    })
  })

  it.each(['Error', 'undefined'] as const)('preserves the thrown %s while independent setup cleanup operations fail', (kind) => {
    withFixture((fixture) => {
      const primary = kind === 'Error' ? fixture.operationError : undefined
      fixture.failures.set('create', { mode: 'throw', value: primary })
      fixture.freeFailures.set('startup', fixture.cleanupError)
      fixture.restoreFailures.set(borrowed.stdin, { mode: 'throw', value: fixture.cleanupError })
      fixture.closeFailures.set('job', { mode: 'throw', value: fixture.cleanupError })
      expectFailure(fixture, primary, true)
      expectReleased(fixture, { liveMemory: ['startup'], liveHandles: [owned.job] })
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
    })
  })

  it.each(['thread', 'process', 'job'] as const)('retains the assignment failure and attempts siblings when closing %s throws', (kind) => {
    withFixture((fixture) => {
      fixture.failures.set('assign', { mode: 'throw', value: fixture.operationError })
      fixture.closeFailures.set(kind, { mode: 'throw', value: fixture.cleanupError })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture, { liveHandles: [owned[kind]] })
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledOnce()
    })
  })

  it.each(['thread', 'process', 'job'] as const)('retains the assignment failure when closing %s returns failure', (kind) => {
    withFixture((fixture) => {
      fixture.failures.set('assign', { mode: 'throw', value: fixture.operationError })
      fixture.closeFailures.set(kind, { mode: 'return' })
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture, { liveHandles: [owned[kind]] })
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledOnce()
    })
  })

  it.each(['return', 'throw'] as const)('attempts all handle closes despite a %s failure from termination', (mode) => {
    withFixture((fixture) => {
      fixture.failures.set('assign', { mode: 'throw', value: fixture.operationError })
      fixture.state.terminateFailure = { mode, value: fixture.cleanupError }
      expectFailure(fixture, fixture.operationError)
      expectReleased(fixture)
      expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
      // All handle-close attempts do not establish exit after failed termination.
      expect(fixture.state.childAlive).toBe(true)
    })
  })

  it('does not retry a thread close that throws after releasing the handle', () => {
    withFixture((fixture) => {
      fixture.closeThrowsAfterRelease.add('thread')
      expectFailure(fixture, fixture.cleanupError)
      expectReleased(fixture)
      expect(fixture.mocks.resumeThread).toHaveBeenCalledOnce()
      expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
      expect(fixture.state.childAlive).toBe(false)
    })
  })

  it.each(['inheritance', 'thread-close'] as const)('reports a false return from %s cleanup without retrying the failed resource', (kind) => {
    withFixture((fixture) => {
      if (kind === 'inheritance') fixture.restoreFailures.set(borrowed.stdin, { mode: 'return' })
      else fixture.closeFailures.set('thread', { mode: 'return' })
      const outcome = attempt(fixture)
      expect(outcome.status).toBe('threw')
      if (outcome.status !== 'threw') throw new Error('The spawn unexpectedly succeeded')
      expect(outcome.reason).toBeInstanceOf(Win32Error)
      expect(outcome.reason).toMatchObject({
        api: kind === 'inheritance' ? 'SetHandleInformation' : 'CloseHandle',
        win32Code: 99,
      })
      expect(fixture.memory.size).toBe(0)
      expect(fixture.restoreAttempts).toEqual(fixture.enabledHandles)
      expect(fixture.invalidReleases).toEqual([])
      if (kind === 'inheritance') {
        expectReleased(fixture)
        expect(fixture.mocks.terminateProcess).toHaveBeenCalledExactlyOnceWith(owned.process, 1)
        expect(fixture.state.childAlive).toBe(false)
      } else {
        expectReleased(fixture, { liveHandles: [owned.thread] })
        expect(fixture.mocks.terminateProcess).not.toHaveBeenCalled()
        expect(fixture.closeAttempts).toEqual([owned.thread, owned.process, owned.job])
        expect(fixture.state.childAlive).toBe(false)
      }
    })
  })
})
