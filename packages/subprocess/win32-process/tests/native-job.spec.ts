import { afterEach, describe, expect, it, vi } from 'vitest'
import { Win32Error } from '../src/errors.ts'
import { nativeWindowsJobPath, probeNativeWindowsJobSupport, spawnNativeWindowsJob } from '../src/native-job.ts'

const native = vi.hoisted(() => ({
  loadFailure: undefined as Error | string | undefined,
  probeFailure: undefined as Error | undefined,
  calls: [] as Array<Record<string, unknown>>,
  owners: [] as Array<{ closeProcess: ReturnType<typeof vi.fn>; closeJob: ReturnType<typeof vi.fn> }>,
}))

vi.mock('@deepseek-ai/dsh-lazy-require', () => ({
  createLazyRequire: (specifier: string) => () => {
    if (!specifier.endsWith('dsh_windows_job.node')) throw new Error(`unexpected native dependency ${specifier}`)
    if (native.loadFailure !== undefined) throw native.loadFailure
    return {
      probeJobSupport: () => {
        if (native.probeFailure !== undefined) throw native.probeFailure
      },
      NativeJob: class {
        pid = 42
        closeProcess = vi.fn()
        closeJob = vi.fn()
        constructor(options: Record<string, unknown>) {
          native.calls.push(options)
          native.owners.push(this)
        }
        pollProcessExit(): null { return null }
        isJobEmpty(): boolean { return false }
        terminate(): void { throw new Error('DSH_WIN32:TerminateJobObject:5') }
      },
    }
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  native.loadFailure = undefined
  native.probeFailure = undefined
  native.calls.length = 0
  native.owners.length = 0
})

function windows(): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  vi.spyOn(process, 'arch', 'get').mockReturnValue('x64')
}

const options = {
  command: 'tool.exe', applicationName: 'C:\\tool.exe', args: ['one two', 'tail\\', '\ud800'],
  cwd: 'C:\\workspace', env: { zebra: 'tail', ALPHA: 'first', Path: 'C:\\bin' },
  stdio: { stdin: 4, stdout: 5, stderr: 6, control: 7 as const },
}

describe('Rust Windows Job boundary', () => {
  it('loads only the package-owned prebuilt and fails without a fallback when it is missing', () => {
    windows()
    expect(nativeWindowsJobPath().replaceAll('\\', '/')).toMatch(/\/win32-process\/native\/prebuilds\/win32-x64\/dsh_windows_job.node$/u)
    const missing = Object.assign(new Error('native payload missing'), { code: 'MODULE_NOT_FOUND' })
    native.loadFailure = missing
    expect(() => { probeNativeWindowsJobSupport() }).toThrow(missing)
    expect(() => spawnNativeWindowsJob(options)).toThrow(missing)
    expect(native.owners).toHaveLength(0)
  })

  it('selects a separate ARM64 payload', () => {
    windows()
    vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64')
    expect(nativeWindowsJobPath().replaceAll('\\', '/')).toContain('/win32-arm64/dsh_windows_job.node')
    expect(() => { probeNativeWindowsJobSupport() }).not.toThrow()
  })

  it('does not load the Windows addon on other platforms', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    expect(() => { probeNativeWindowsJobSupport() }).toThrow('requires Windows x64')
    expect(native.calls).toHaveLength(0)
  })

  it('preserves UTF-16 code units, complete environment, and independent native ownership', () => {
    windows()
    const first = spawnNativeWindowsJob(options)
    const second = spawnNativeWindowsJob(options)
    const request = native.calls[0]
    expect(request?.commandLine).toEqual(Buffer.from('tool.exe "one two" tail\\ \ud800\0', 'utf16le'))
    expect(request?.environment).toEqual(Buffer.from('ALPHA=first\0Path=C:\\bin\0zebra=tail\0\0', 'utf16le'))
    expect(request?.control).toBe(7)
    expect(first.pollProcessExit()).toBeUndefined()
    first.closeProcess()
    first.closeJob()
    expect(native.owners[0]?.closeProcess).toHaveBeenCalledOnce()
    expect(native.owners[0]?.closeJob).toHaveBeenCalledOnce()
    expect(native.owners[1]?.closeProcess).not.toHaveBeenCalled()
    expect(second.isJobEmpty()).toBe(false)
  })

  it('keeps the input order of environment keys that differ only in case', () => {
    windows()
    spawnNativeWindowsJob({ ...options, env: { Path: 'first', PATH: 'second' } })
    expect(native.calls[0]?.environment).toEqual(Buffer.from('Path=first\0PATH=second\0\0', 'utf16le'))
  })

  it('preserves a non-Error native rejection without rewriting it', () => {
    windows()
    native.loadFailure = 'native loader rejected'
    let rejected: unknown
    try {
      probeNativeWindowsJobSupport()
    } catch (error) {
      rejected = error
    }
    expect(rejected).toBe(native.loadFailure)
  })

  it('keeps Win32 error identity and does not mask unexpected native failures', () => {
    windows()
    native.probeFailure = new Error('DSH_WIN32:CreateJobObjectW:5')
    expect(() => { probeNativeWindowsJobSupport() }).toThrow(Win32Error)
    expect(() => { probeNativeWindowsJobSupport() }).toThrow('CreateJobObjectW failed (Win32 5)')
    const owner = spawnNativeWindowsJob(options)
    expect(() => { owner.terminate(1) }).toThrow('TerminateJobObject failed (Win32 5)')
    const failure = new Error('native module initialization failed')
    native.probeFailure = failure
    expect(() => { probeNativeWindowsJobSupport() }).toThrow(failure)
  })

  it('preserves the primary Win32 code and exposes suspended-child rollback failures', () => {
    windows()
    native.probeFailure = new Error(
      'DSH_WIN32:AssignProcessToJobObject:5:rollback cleanup failed: TerminateProcess failed (Win32 6); WaitForSingleObject failed or returned status 87',
    )
    let caught: unknown
    try {
      probeNativeWindowsJobSupport()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect(caught).toMatchObject({
      api: 'AssignProcessToJobObject',
      win32Code: 5,
    })
    expect((caught as Error).message).toContain('rollback cleanup failed')
    expect((caught as Error).message).toContain('TerminateProcess failed (Win32 6)')
    expect((caught as Error).message).toContain('WaitForSingleObject')
  })
})
