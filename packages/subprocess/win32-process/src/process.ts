/** Typed Win32 process operations over the shared binding table. */

import * as abi from './abi.ts'
import { inheritedControlStdio } from './control-stdio.ts'
import {
  allocProcessInfo,
  allocPtrSlot,
  allocStartupInfo,
  allocUint32,
  decodeProcessInfo,
  decodePtr,
  decodeUint32,
  encodeStartupInfo,
  isNullPtr,
  throwLastError,
  throwWin32,
} from './ffi.ts'
import type { NativePtr, Win32ProcessBindings } from './ffi.ts'
import { requireKoffi } from './koffi.ts'

/**
 * Quote one argument according to CommandLineToArgvW parsing.
 * @param argument - one argv entry.
 * @returns bare or quoted command-line segment.
 */
export function quoteArg(argument: string): string {
  if (argument === '') return '""'
  if (!/[\s"]/u.test(argument)) return argument
  let quoted = '"'
  for (let index = 0; index < argument.length; index++) {
    let backslashes = 0
    while (index < argument.length && argument.charAt(index) === '\\') {
      backslashes += 1
      index += 1
    }
    if (index === argument.length) {
      quoted += '\\'.repeat(backslashes * 2)
    } else if (argument.charAt(index) === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"'
    } else {
      quoted += '\\'.repeat(backslashes) + argument.charAt(index)
    }
  }
  return quoted + '"'
}

/**
 * Build the mutable command line accepted by CreateProcessAsUserW.
 * @param program - executable argv entry.
 * @param args - remaining argv entries.
 * @returns joined Win32 command line.
 */
export function buildCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(quoteArg).join(' ')
}

interface ProcessSpawnOptions {
  /** Executable argv entry passed through CreateProcess. */
  command: string
  /** Arguments excluding the executable. */
  args: readonly string[]
  /** Existing child working directory. */
  cwd: string
}

/** Ordinary process creation inputs used by the local Win32 runner. */
export interface CurrentTokenProcessSpawnOptions extends ProcessSpawnOptions {
  /** Resolved executable path passed separately from the preserved argv entry. */
  applicationName: string
  /** Complete target environment passed without mutating the runner. */
  env: Readonly<Record<string, string>>
  /** Runner CRT descriptors carrying target stdin, stdout, and stderr. */
  stdio: CurrentTokenStdioFileDescriptors
}

/** Runner CRT descriptors whose OS handles become the target standard handles. */
export interface CurrentTokenStdioFileDescriptors {
  stdin: number
  stdout: number
  stderr: number
  /** Optional carrier and target descriptor for the inherited control pipe. */
  control?: 7
}

/** Restricted-token process creation inputs owned by the Windows ACL sandbox. */
export interface RestrictedProcessSpawnOptions extends ProcessSpawnOptions {
  /** Restricted primary token supplied by sandbox policy. */
  token: NativePtr
  /** Optional control pipe inherited at the same descriptor in the payload. */
  controlFileDescriptor?: 7
}

/** Piped child resources whose process and read handles remain caller-owned. */
export interface SpawnedPipedProcess {
  /** Direct child process id. */
  pid: number
  /** Process handle closed by waitForProcessExit. */
  process: NativePtr
  /** Stdout pipe read end closed by drainPipe. */
  stdoutRead: NativePtr
  /** Stderr pipe read end closed by drainPipe. */
  stderrRead: NativePtr
}

/** Suspended child assigned to one caller-owned kill-on-close Job before resume. */
export interface SpawnedJobProcess {
  /** Direct child process id. */
  pid: number
  /** Process handle closed by waitForProcessExit. */
  process: NativePtr
  /** Job handle closed by the lifecycle owner. */
  job: NativePtr
}

interface PipePair {
  read: NativePtr
  write: NativePtr
}

function freeNative(pointer: NativePtr | undefined): void {
  if (pointer !== undefined) requireKoffi().free(pointer)
}

/** Attempt one independent cleanup without replacing an earlier failure. */
function attemptCleanup(operation: () => void, failures: unknown[]): void {
  try {
    operation()
  } catch (error) {
    failures.push(error)
  }
}

/** Check a cleanup BOOL without allowing it to replace an earlier operation error. */
function closeHandleChecked(api: Win32ProcessBindings, handle: NativePtr | null | undefined): void {
  if (!isNullPtr(handle) && api.closeHandle(handle) === 0) throwLastError(api, 'CloseHandle')
}

function terminateProcessChecked(api: Win32ProcessBindings, process: NativePtr): void {
  if (api.terminateProcess(process, 1) === 0) throwLastError(api, 'TerminateProcess')
}

function restoreInheritanceChecked(api: Win32ProcessBindings, handle: NativePtr): void {
  if (api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, 0) === 0) {
    throwLastError(api, 'SetHandleInformation', 'restore inherit')
  }
}

function createPipe(api: Win32ProcessBindings, owned: Set<NativePtr>): PipePair {
  const readSlot = allocPtrSlot()
  let writeSlot: NativePtr | undefined
  let pair: PipePair | undefined
  let operationFailed = false
  let operationError: unknown
  try {
    writeSlot = allocPtrSlot()
    if (api.createPipe(readSlot, writeSlot, null, 0) === 0) throwLastError(api, 'CreatePipe')
    let read: NativePtr | null = null
    let write: NativePtr | null = null
    let decodeFailed = false
    let decodeError: unknown
    try {
      read = decodePtr(readSlot)
      if (read !== null) owned.add(read)
    } catch (error) {
      decodeFailed = true
      decodeError = error
    }
    try {
      write = decodePtr(writeSlot)
      if (write !== null) owned.add(write)
    } catch (error) {
      if (!decodeFailed) {
        decodeFailed = true
        decodeError = error
      }
    }
    if (decodeFailed) throw decodeError
    if (read === null || write === null) {
      throw new Error('CreatePipe succeeded but returned a null read or write handle')
    }
    pair = { read, write }
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  const cleanupFailures: unknown[] = []
  attemptCleanup(() => { freeNative(writeSlot) }, cleanupFailures)
  attemptCleanup(() => { freeNative(readSlot) }, cleanupFailures)
  if (operationFailed) throw operationError
  if (cleanupFailures.length > 0) throw cleanupFailures[0]
  if (pair === undefined) throw new Error('CreatePipe completed without a pipe pair')
  return pair
}

function closeOwned(
  api: Win32ProcessBindings,
  owned: Set<NativePtr>,
  inherited: Set<NativePtr>,
  handle: NativePtr,
): void {
  /* v8 ignore next -- each successfully decoded pipe end is uniquely owned. */
  if (!owned.delete(handle)) return
  closeHandleChecked(api, handle)
  inherited.delete(handle)
}

function closeAllOwned(api: Win32ProcessBindings, owned: Set<NativePtr>, failures: unknown[]): void {
  for (const handle of [...owned]) {
    owned.delete(handle)
    attemptCleanup(() => { closeHandleChecked(api, handle) }, failures)
  }
}

function createRestrictedProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
  commandLine: string,
  creationFlags: number,
  startupInfo: NativePtr,
  processInfo: NativePtr,
): number {
  // The sandbox mutates its process environment before this call. Passing an
  // explicit block through Koffi makes CreateProcessAsUserW reject the request
  // with ERROR_INVALID_PARAMETER, so lpEnvironment remains NULL.
  return api.createProcessAsUserW(
    options.token,
    null,
    commandLine,
    null,
    null,
    1,
    creationFlags,
    null,
    options.cwd,
    startupInfo,
    processInfo,
  )
}

/**
 * Spawn a process with anonymous-pipe stdout/stderr and immediate stdin EOF.
 * New console windows start hidden without changing console inheritance.
 * @param api - active binding table.
 * @param options - command, cwd, args, and restricted primary token.
 * @returns caller-owned process and pipe read handles.
 */
export function spawnPipedProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
): SpawnedPipedProcess {
  const owned = new Set<NativePtr>()
  const inherited = new Set<NativePtr>()
  let startupInfo: NativePtr | undefined
  let processInfo: NativePtr | undefined
  let processHandle: NativePtr | null = null
  let result: SpawnedPipedProcess | undefined
  let operationFailed = false
  let operationError: unknown
  try {
    const stdIn = createPipe(api, owned)
    const stdOut = createPipe(api, owned)
    const stdErr = createPipe(api, owned)
    for (const [handle, label] of [
      [stdIn.read, 'stdin read end'],
      [stdOut.write, 'stdout write end'],
      [stdErr.write, 'stderr write end'],
    ] as const) {
      if (api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0) {
        throwLastError(api, 'SetHandleInformation', label)
      }
      inherited.add(handle)
    }
    startupInfo = allocStartupInfo()
    encodeStartupInfo(startupInfo, {
      cb: abi.STARTUPINFOW_SIZE,
      dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
      wShowWindow: abi.SW_HIDE,
      hStdInput: stdIn.read,
      hStdOutput: stdOut.write,
      hStdError: stdErr.write,
    })
    processInfo = allocProcessInfo()
    const created = createRestrictedProcess(
      api,
      options,
      buildCommandLine(options.command, options.args),
      0,
      startupInfo,
      processInfo,
    )
    if (created === 0) {
      const win32Code = api.getLastError()
      throwWin32(api, 'CreateProcessAsUserW', win32Code, `command: ${options.command}, cwd: ${options.cwd}`)
    }
    const info = decodeProcessInfo(processInfo)
    if (info.hProcess !== null) {
      processHandle = info.hProcess
      owned.add(info.hProcess)
    }
    if (info.hThread !== null) owned.add(info.hThread)
    if (info.hProcess === null || info.hThread === null) {
      throw new Error(`CreateProcessAsUserW succeeded but returned null process/thread handles (pid ${info.dwProcessId})`)
    }
    closeOwned(api, owned, inherited, stdIn.read)
    closeOwned(api, owned, inherited, stdIn.write)
    closeOwned(api, owned, inherited, stdOut.write)
    closeOwned(api, owned, inherited, stdErr.write)
    closeOwned(api, owned, inherited, info.hThread)
    result = {
      pid: info.dwProcessId,
      process: info.hProcess,
      stdoutRead: stdOut.read,
      stderrRead: stdErr.read,
    }
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  const cleanupFailures: unknown[] = []
  attemptCleanup(() => { freeNative(processInfo) }, cleanupFailures)
  attemptCleanup(() => { freeNative(startupInfo) }, cleanupFailures)
  if (!operationFailed && cleanupFailures.length > 0) {
    operationFailed = true
    operationError = cleanupFailures[0]
  }
  if (!operationFailed && result === undefined) {
    operationFailed = true
    operationError = new Error('spawnPipedProcess completed without a result')
  }
  if (operationFailed) {
    for (const handle of [...inherited]) {
      inherited.delete(handle)
      attemptCleanup(() => { restoreInheritanceChecked(api, handle) }, cleanupFailures)
    }
    const childProcess = processHandle
    if (childProcess !== null) {
      attemptCleanup(() => { terminateProcessChecked(api, childProcess) }, cleanupFailures)
    }
    closeAllOwned(api, owned, cleanupFailures)
    throw operationError
  }
  if (result === undefined) throw new Error('spawnPipedProcess result invariant violated')
  owned.delete(result.process)
  owned.delete(result.stdoutRead)
  owned.delete(result.stderrRead)
  return result
}

/**
 * Drain one anonymous pipe until the writer closes it.
 * @param api - active binding table.
 * @param handle - caller-owned pipe read end.
 * @returns complete bytes read before EOF; the read handle receives one close attempt.
 * @throws when a Win32 pipe operation or checked handle close fails; an earlier pipe error remains primary.
 */
export async function drainPipe(
  api: Win32ProcessBindings,
  handle: NativePtr,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let countSlot: NativePtr | undefined
  let result: Buffer | undefined
  let operationFailed = false
  let operationError: unknown
  try {
    countSlot = allocUint32()
    for (;;) {
      const peeked = api.peekNamedPipe(handle, null, 0, null, countSlot, null)
      if (peeked === 0) {
        const win32Code = api.getLastError()
        if (win32Code === abi.ERROR_BROKEN_PIPE || win32Code === abi.ERROR_NO_DATA) break
        throwLastError(api, 'PeekNamedPipe', `drain failure after ${chunks.length} chunk(s)`)
      }
      const available = decodeUint32(countSlot)
      if (available > 0) {
        const chunk = Buffer.alloc(available)
        if (api.readFile(handle, chunk, chunk.length, countSlot, null) === 0) {
          throwLastError(api, 'ReadFile', `drain failure after ${chunks.length} chunk(s)`)
        }
        chunks.push(chunk.subarray(0, decodeUint32(countSlot)))
      }
      await new Promise<void>(resolve => setTimeout(resolve, 1))
    }
    result = Buffer.concat(chunks)
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  const cleanupFailures: unknown[] = []
  attemptCleanup(() => { freeNative(countSlot) }, cleanupFailures)
  attemptCleanup(() => { closeHandleChecked(api, handle) }, cleanupFailures)
  if (operationFailed) throw operationError
  if (cleanupFailures.length > 0) throw cleanupFailures[0]
  if (result === undefined) throw new Error('drainPipe completed without a result')
  return result
}

/**
 * Wait for a process and always close its handle.
 * @param api - active binding table.
 * @param process - caller-owned process handle.
 * @returns direct process exit code.
 * @throws when waiting, reading the exit code, or closing the process handle fails;
 *   an earlier wait or decode error remains primary.
 */
export function waitForProcessExit(api: Win32ProcessBindings, process: NativePtr): number {
  let exitCodeSlot: NativePtr | undefined
  let result: number | undefined
  let operationFailed = false
  let operationError: unknown
  try {
    if (api.waitForSingleObject(process, abi.INFINITE) === 0xFFFFFFFF) {
      throwLastError(api, 'WaitForSingleObject')
    }
    exitCodeSlot = allocUint32()
    if (api.getExitCodeProcess(process, exitCodeSlot) === 0) throwLastError(api, 'GetExitCodeProcess')
    result = decodeUint32(exitCodeSlot)
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  const cleanupFailures: unknown[] = []
  attemptCleanup(() => { freeNative(exitCodeSlot) }, cleanupFailures)
  attemptCleanup(() => { closeHandleChecked(api, process) }, cleanupFailures)
  if (operationFailed) throw operationError
  if (cleanupFailures.length > 0) throw cleanupFailures[0]
  if (result === undefined) throw new Error('waitForProcessExit completed without an exit code')
  return result
}

function createKillOnCloseJob(api: Win32ProcessBindings): NativePtr {
  const job = api.createJobObjectW(null, null)
  if (isNullPtr(job)) throwLastError(api, 'CreateJobObjectW')
  try {
    const information = Buffer.alloc(abi.JOBOBJECT_EXTENDED_LIMIT_SIZE)
    information.writeUInt32LE(
      abi.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      abi.JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
    )
    if (api.setInformationJobObject(
      job,
      abi.JobObjectExtendedLimitInformation,
      information,
      information.length,
    ) === 0) throwLastError(api, 'SetInformationJobObject')
    return job
  } catch (error) {
    const failures = [error]
    attemptCleanup(() => { closeHandleChecked(api, job) }, failures)
    throw failures[0]
  }
}

interface ProcessStandardHandles {
  stdin: NativePtr
  stdout: NativePtr
  stderr: NativePtr
  control?: { fileDescriptor: 7; handle: NativePtr }
}

// Koffi exposes PVOID as an unsigned 64-bit bigint on supported Windows hosts.
const UV_INVALID_OS_FILE_HANDLE = 0xffff_ffff_ffff_ffffn
const UV_INVALID_FILE_DESCRIPTOR = 0xffff_ffff_ffff_fffen

function inheritedStandardHandles(api: Win32ProcessBindings, controlFileDescriptor?: 7): ProcessStandardHandles {
  const get = (selector: number, label: string): NativePtr => {
    const handle = api.getStdHandle(selector)
    if (!isNullPtr(handle)) return handle
    throwLastError(api, 'GetStdHandle', `null ${label} handle`)
  }
  return {
    stdin: get(abi.STD_INPUT_HANDLE, 'stdin'),
    stdout: get(abi.STD_OUTPUT_HANDLE, 'stdout'),
    stderr: get(abi.STD_ERROR_HANDLE, 'stderr'),
    ...controlFileDescriptor === undefined ? {} : {
      control: { fileDescriptor: controlFileDescriptor, handle: descriptorHandle(api, controlFileDescriptor, 'control') },
    },
  }
}

function descriptorHandle(api: Win32ProcessBindings, fileDescriptor: number, label: string): NativePtr {
  const handle = api.uvGetOsfhandle(fileDescriptor)
  if (
    isNullPtr(handle)
      || handle === UV_INVALID_OS_FILE_HANDLE
      || handle === UV_INVALID_FILE_DESCRIPTOR
  ) {
    throw new Error(`uv_get_osfhandle returned an invalid handle for target ${label} fd ${String(fileDescriptor)}`)
  }
  return handle
}

/** Shared suspended-create, Job-assignment, and resume lifecycle. */
function spawnJobProcess(
  api: Win32ProcessBindings,
  options: ProcessSpawnOptions,
  resolveStdio: () => ProcessStandardHandles,
  createName: 'CreateProcessAsUserW',
  create: (startupInfo: NativePtr, processInfo: NativePtr) => number,
): SpawnedJobProcess {
  const enabled: NativePtr[] = []
  let startupInfo: NativePtr | undefined
  let processInfo: NativePtr | undefined
  let controlDescriptorBlock: { pointer: NativePtr; length: number } | undefined
  let processHandle: NativePtr | null = null
  let threadHandle: NativePtr | null = null
  let assigned = false
  const job = createKillOnCloseJob(api)
  try {
    let info: ReturnType<typeof decodeProcessInfo>
    let prepared = false
    try {
      const stdio = resolveStdio()
      const inherited: Array<readonly [NativePtr, string]> = [
        [stdio.stdin, 'stdin'],
        [stdio.stdout, 'stdout'],
        [stdio.stderr, 'stderr'],
      ]
      if (stdio.control !== undefined) inherited.push([stdio.control.handle, 'control'])
      for (const [handle, label] of inherited) {
        if (api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0) {
          throwLastError(api, 'SetHandleInformation', `${label} (enable inherit)`)
        }
        enabled.push(handle)
      }
      const controlBytes = stdio.control === undefined
        ? undefined
        : inheritedControlStdio(api, { ...stdio, control: stdio.control })
      if (controlBytes !== undefined) {
        const koffi = requireKoffi()
        controlDescriptorBlock = { pointer: koffi.alloc('uint8', controlBytes.length) as NativePtr, length: controlBytes.length }
        koffi.encode(controlDescriptorBlock.pointer, 'uint8', controlBytes, controlBytes.length)
      }
      startupInfo = allocStartupInfo()
      encodeStartupInfo(startupInfo, {
        cb: abi.STARTUPINFOW_SIZE,
        // Preserve console inheritance: CREATE_NO_WINDOW can fail restricted-token DLL initialization.
        dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
        wShowWindow: abi.SW_HIDE,
        hStdInput: stdio.stdin,
        hStdOutput: stdio.stdout,
        hStdError: stdio.stderr,
        ...controlDescriptorBlock === undefined ? {} : {
          cbReserved2: controlDescriptorBlock.length,
          lpReserved2: controlDescriptorBlock.pointer,
        },
      })
      processInfo = allocProcessInfo()
      if (create(startupInfo, processInfo) === 0) {
        throwLastError(api, createName, `command: ${options.command}, cwd: ${options.cwd}`)
      }
      info = decodeProcessInfo(processInfo)
      processHandle = info.hProcess
      threadHandle = info.hThread
      if (info.hProcess === null || info.hThread === null) {
        throw new Error(`${createName} succeeded but returned null process/thread handles (pid ${info.dwProcessId})`)
      }
      prepared = true
    } finally {
      const allocations = [processInfo, startupInfo, controlDescriptorBlock?.pointer]
      processInfo = undefined
      startupInfo = undefined
      controlDescriptorBlock = undefined
      const failures: unknown[] = []
      for (const pointer of allocations) attemptCleanup(() => { freeNative(pointer) }, failures)
      for (const handle of enabled.splice(0)) {
        // Returned reset failures remain best-effort; throws abort preparation.
        attemptCleanup(() => { restoreInheritanceChecked(api, handle) }, failures)
      }
      if (prepared && failures.length > 0) throw failures[0]
    }
    if (api.assignProcessToJobObject(job, info.hProcess) === 0) {
      throwLastError(api, 'AssignProcessToJobObject', `pid ${info.dwProcessId}`)
    }
    assigned = true
    const previousSuspendCount = api.resumeThread(info.hThread)
    if (previousSuspendCount === 0xFFFFFFFF) {
      throwLastError(api, 'ResumeThread', `pid ${info.dwProcessId}`)
    }
    if (previousSuspendCount !== 1) {
      throw new Error(`ResumeThread returned unexpected suspend count ${previousSuspendCount} for newly created pid ${info.dwProcessId}; expected 1`)
    }
    const thread = threadHandle
    threadHandle = null
    closeHandleChecked(api, thread)
    return { pid: info.dwProcessId, process: info.hProcess, job }
  } catch (error) {
    const failures = [error]
    const childProcess = processHandle
    const childThread = threadHandle
    processHandle = null
    threadHandle = null
    if (!assigned && childProcess !== null) {
      attemptCleanup(() => { terminateProcessChecked(api, childProcess) }, failures)
    }
    for (const handle of [childThread, childProcess, job]) {
      attemptCleanup(() => { closeHandleChecked(api, handle) }, failures)
    }
    throw failures[0]
  }
}

/**
 * Spawn a restricted-token process suspended with hidden initial windows, assign its Job, then resume it.
 * @param api - active binding table.
 * @param options - command, cwd, args, and restricted primary token.
 * @returns caller-owned process and Job handles after successful resume.
 * @remarks Node clears stdio handle inheritability at startup through
 * uv_disable_stdio_inheritance. This operation temporarily restores the bits
 * required by STARTF_USESTDHANDLES. Scratch release and inheritance reset
 * precede assignment/resume. BOOL results from CloseHandle, TerminateProcess,
 * and inheritance restoration are checked. Cleanup failures abort transfer
 * and are attempted independently; an earlier operation failure remains
 * primary. Failed cleanup is not retried and does not confirm handle release,
 * inheritance restoration, or child exit. Outputs not successfully decoded
 * leave child handles unknown.
 */
export function spawnInheritedJobProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
): SpawnedJobProcess {
  const commandLine = buildCommandLine(options.command, options.args)
  return spawnJobProcess(api, options, () => inheritedStandardHandles(api, options.controlFileDescriptor), 'CreateProcessAsUserW', (startupInfo, processInfo) =>
    createRestrictedProcess(
      api,
      options,
      commandLine,
      abi.CREATE_SUSPENDED,
      startupInfo,
      processInfo,
    ))
}
