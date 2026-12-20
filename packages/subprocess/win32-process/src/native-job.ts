/** Rust ownership of ordinary Windows process and Job handles in the isolated runner. */

import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Win32Error } from './errors.ts'
import { buildCommandLine } from './process.ts'
import type { CurrentTokenProcessSpawnOptions } from './process.ts'

/** One owned process/Job pair; raw handles remain inside the native addon. */
export interface NativeWindowsJob {
  /** Direct process id. */
  readonly pid: number
  /** Read the direct exit code, or undefined while its handle is unsignalled. */
  readonly pollProcessExit: () => number | undefined
  /** Read whether the Job has no active processes; a released Job is empty. */
  readonly isJobEmpty: () => boolean
  /** Terminate all active processes in the owned Job. */
  readonly terminate: (code: number) => void
  /** Close only the direct process handle. */
  readonly closeProcess: () => void
  /** Close the Job; kill-on-close terminates any remaining members. */
  readonly closeJob: () => void
}

/** Optional Job-wide quotas applied before the suspended target can execute. */
export interface WindowsJobLimits {
  /** Total live Job members, including a terminal relay and inherited helpers. */
  activeProcessLimit?: number
  /** Total committed virtual-memory bytes across all Job members. */
  jobMemoryLimitBytes?: number
  /** CPU hard cap in hundredths of one percent; range 1 through 10,000. */
  cpuRate?: number
}

interface NativeSpawnOptions {
  application: Buffer
  commandLine: Buffer
  cwd: Buffer
  environment: Buffer
  stdin: number
  stdout: number
  stderr: number
  control?: number
  limits?: WindowsJobLimits
}

interface NativeJobBinding extends Omit<NativeWindowsJob, 'pollProcessExit'> {
  pollProcessExit(): number | null | undefined
}

interface NativeModule {
  NativeJob: new (options: NativeSpawnOptions) => NativeJobBinding
  probeJobSupport(): void
}

/**
 * Resolve the packaged Windows addon without loading it on other platforms.
 * @returns exact native binary path below this package's manifest directory.
 */
export function nativeWindowsJobPath(): string {
  const manifest = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-win32-process/package.json')
  return join(dirname(manifest), 'native', 'prebuilds', `win32-${process.arch}`, 'dsh_windows_job.node')
}

function nativeModule(): NativeModule {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('Windows Job native owner requires Windows x64 or ARM64')
  }
  return createLazyRequire<NativeModule>(nativeWindowsJobPath(), import.meta.url)()
}

/** Preserve the existing typed Win32 failure at the native boundary. */
function callNative<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    const match = error instanceof Error ? /^DSH_WIN32:([A-Za-z0-9_]+):(\d+)(?::([\s\S]*))?$/u.exec(error.message) : null
    if (match !== null) throw new Win32Error(match[1] as string, Number(match[2]), match[3])
    throw error
  }
}

/**
 * Verify that the installed native owner can create and release a kill-on-close Job.
 * @throws when the binary, Node-API entry, or operating-system capability is unavailable.
 */
export function probeNativeWindowsJobSupport(): void {
  callNative(() => { nativeModule().probeJobSupport() })
}

/**
 * Create a suspended target, assign its Job, and resume it through Rust Node-API.
 * @param options - resolved executable, complete target environment, and runner-owned carriers.
 * @returns the owned native process/Job pair after successful resume.
 */
export function spawnNativeWindowsJob(options: CurrentTokenProcessSpawnOptions & { limits?: WindowsJobLimits }): NativeWindowsJob {
  const entries = Object.entries(options.env).sort(([left], [right]) => {
    const a = left.toUpperCase()
    const b = right.toUpperCase()
    return a < b ? -1 : a > b ? 1 : 0
  })
  const wide = (value: string): Buffer => Buffer.from(`${value}\0`, 'utf16le')
  const native = callNative(() => new (nativeModule().NativeJob)({
    application: wide(options.applicationName),
    commandLine: wide(buildCommandLine(options.command, options.args)),
    cwd: wide(options.cwd),
    environment: Buffer.from(`${entries.map(([key, value]) => `${key}=${value}`).join('\0')}\0\0`, 'utf16le'),
    ...options.stdio,
    ...options.limits === undefined ? {} : { limits: options.limits },
  }))
  return {
    pid: native.pid,
    pollProcessExit: () => callNative(() => native.pollProcessExit() ?? undefined),
    isJobEmpty: () => callNative(() => native.isJobEmpty()),
    terminate: (code) => { callNative(() => { native.terminate(code) }) },
    closeProcess: () => { callNative(() => { native.closeProcess() }) },
    closeJob: () => { callNative(() => { native.closeJob() }) },
  }
}
