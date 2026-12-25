import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import type { PersistentPwshCommand } from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { describe, expect, it, vi } from 'vitest'
import { registerDesktopDrive } from '../src/desktop-drive.ts'
import { desktopDriveInstallScript, desktopDriveUpdateScript } from '../src/desktop-drive-script.ts'

function makeAgent(): { agent: Agent; dispose: () => Promise<void> } {
  const ctx = new Context()
  return {
    agent: { ctx } as Agent,
    dispose: () => ctx.fiber.dispose(),
  }
}

function makeToolExec(name: string, agent?: Agent): ToolRunContext {
  const callId = brandString<ToolCallId>('call-1')
  return {
    name,
    callId,
    rootCallId: callId,
    token: Symbol('tok-1') as ToolExecutionToken,
    arguments: {},
    signal: new AbortController().signal,
    deferContext: () => {},
    concludeTurn: () => {},
    ...(agent === undefined ? {} : { agent }),
  }
}

function makeRun(owner: Agent, sessionId: string, fresh = true, reply = 'DSH_DESKTOP_DRIVE_READY\nDSH_DESKTOP_DRIVE_UPDATED') {
  const commands: string[] = []
  const reset = vi.fn(async () => {})
  const synchronize = vi.fn(async (script: string) => { commands.push(script); return reply })
  const run: PersistentPwshCommand = {
    owner,
    sessionId: sessionId as TerminalSessionId,
    exec: makeToolExec('pwsh_persistent', owner),
    fresh,
    signal: new AbortController().signal,
    initialize: vi.fn(async (script: string) => { commands.push(script); return reply }),
    synchronize,
    reset,
  }
  return { run, commands, synchronize, reset }
}

describe('desktop-drive mirror', () => {
  it('generates install and update scripts and rejects invalid handle/ttl', () => {
    expect(desktopDriveInstallScript()).toContain('DSH_DESKTOP_DRIVE_READY')
    expect(desktopDriveUpdateScript(undefined, undefined, 0)).toContain('.Clear()')
    expect(desktopDriveUpdateScript('{"xml":"<x/>"}', '42', 1000)).toContain("Update('42'")
    expect(() => desktopDriveUpdateScript('{}', "42'; bad", 10)).toThrow(TypeError)
    expect(() => desktopDriveUpdateScript('{}', '42', 1.5)).toThrow(TypeError)
  })

  it('mirrors device_inspect snapshots, clears on device_act, and handles restart/failure paths', async () => {
    const ctx = new Context()
    const { agent, dispose } = makeAgent()
    registerDesktopDrive(ctx, { maxSnapshotBytes: 1024, snapshotTtlMs: 30_000 })

    const execInspect = { agent, name: 'device_inspect' } as ToolRunContext
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '0x2a' } }, xml: '<device_state/>' },
    } as never)

    const nonFresh = makeRun(agent, 's-1', false)
    const msg = await ctx.waterfall('pwsh-persistent/command', nonFresh.run, async () => 'ran')
    expect(msg).toContain('restarted')
    expect(nonFresh.reset).toHaveBeenCalledOnce()

    const fresh = makeRun(agent, 's-1', true)
    const ok = await ctx.waterfall('pwsh-persistent/command', fresh.run, async () => 'ran')
    expect(ok).toBe('ran')
    expect(fresh.commands.some(c => c.includes('Remove-Variable'))).toBe(true)

    const execAct = { agent, name: 'device_act' } as ToolRunContext
    ctx.emit('tools/result', execAct, { isError: false, value: {} } as never)
    expect(await ctx.waterfall('pwsh-persistent/command', fresh.run, async () => 'cleared')).toBe('cleared')

    const badInstall = makeRun(agent, 's-2', true, 'NO_MARKER')
    expect(await ctx.waterfall('pwsh-persistent/command', badInstall.run, async () => 'ran')).toContain('unavailable')

    await ctx.parallel('pwsh-persistent/session-close', agent, 's-1' as TerminalSessionId)
    const syncFail = makeRun(agent, 's-3', true, 'DSH_DESKTOP_DRIVE_READY')
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<device_state/>' },
    } as never)
    expect(await ctx.waterfall('pwsh-persistent/command', syncFail.run, async () => 'ran')).toContain('synchronization failed')

    // Invalid handles, oversized JSON, errors are ignored silently.
    ctx.emit('tools/result', execInspect, { isError: true, value: {} } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: null } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: { target: null } } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: { target: { win32: null } } } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: { target: { win32: { windowHandle: 'invalid' } } } } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: { target: { win32: { windowHandle: '0' } } } } as never)
    ctx.emit('tools/result', execInspect, { isError: false, value: { target: { win32: { windowHandle: '42' } }, pad: 'x'.repeat(2000) } } as never)

    // Cover concurrent invalidation during sync and sync throw cleanup.
    const raceRun = makeRun(agent, 's-race', true, 'DSH_DESKTOP_DRIVE_READY\nDSH_DESKTOP_DRIVE_UPDATED')
    let invalidated = false
    raceRun.synchronize.mockImplementation(async () => {
      if (!invalidated) {
        invalidated = true
        ctx.emit('tools/result', execAct, { isError: false, value: {} } as never)
      }
      return 'DSH_DESKTOP_DRIVE_UPDATED'
    })
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<ok/>' },
    } as never)
    expect(await ctx.waterfall('pwsh-persistent/command', raceRun.run, async () => 'raced')).toBe('raced')

    const raceFail = makeRun(agent, 's-race-fail', true, 'DSH_DESKTOP_DRIVE_READY')
    let execCount = 0
    raceFail.synchronize.mockImplementation(async (script) => {
      if (script.includes('Convert]::FromBase64String')) {
        execCount++
        if (execCount === 1) {
          ctx.emit('tools/result', execAct, { isError: false, value: {} } as never)
          return 'DSH_DESKTOP_DRIVE_UPDATED'
        }
        return 'NO_MARKER'
      }
      return ''
    })
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<ok/>' },
    } as never)
    expect(await ctx.waterfall('pwsh-persistent/command', raceFail.run, async () => 'ran')).toContain('stale')

    const throwRun = makeRun(agent, 's-throw', true, 'DSH_DESKTOP_DRIVE_READY')
    throwRun.synchronize.mockRejectedValue(new Error('sync boom'))
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<ok/>' },
    } as never)
    await expect(ctx.waterfall('pwsh-persistent/command', throwRun.run, async () => 'ran')).rejects.toThrow('sync boom')

    const throwBoth = makeRun(agent, 's-both', true, 'DSH_DESKTOP_DRIVE_READY')
    throwBoth.synchronize.mockRejectedValue(new Error('sync boom'))
    throwBoth.reset.mockRejectedValueOnce(new Error('reset boom'))
    ctx.emit('tools/result', execInspect, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<ok/>' },
    } as never)
    await expect(ctx.waterfall('pwsh-persistent/command', throwBoth.run, async () => 'ran')).rejects.toBeInstanceOf(AggregateError)

    await dispose()
    const badCleanupCtx = new Context()
    const a2 = makeAgent()
    const a3 = makeAgent()
    registerDesktopDrive(badCleanupCtx, { maxSnapshotBytes: 1024, snapshotTtlMs: 30_000 })
    const badShell = makeRun(a2.agent, 's-bad', true, 'DSH_DESKTOP_DRIVE_READY')
    const otherShell = makeRun(a3.agent, 's-other', true, 'DSH_DESKTOP_DRIVE_READY')
    await badCleanupCtx.waterfall('pwsh-persistent/command', badShell.run, async () => 'ok')
    await badCleanupCtx.waterfall('pwsh-persistent/command', otherShell.run, async () => 'ok')
    await badCleanupCtx.parallel('pwsh-persistent/session-close', a2.agent, 's-other' as TerminalSessionId)
    await badCleanupCtx.parallel('pwsh-persistent/session-close', a2.agent, 's-missing' as TerminalSessionId)
    await a2.dispose()
    const abortedRun = makeRun(a3.agent, 's-other', true, 'DSH_DESKTOP_DRIVE_READY')
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    Object.assign(abortedRun.run, { signal: abortCtrl.signal })
    badCleanupCtx.emit('tools/result', { agent: a3.agent, name: 'device_inspect' } as ToolRunContext, {
      isError: false,
      value: { target: { win32: { windowHandle: '42' } }, xml: '<ok/>' },
    } as never)
    await badCleanupCtx.waterfall('pwsh-persistent/command', abortedRun.run, async () => 'ok')
    badCleanupCtx.emit('tools/result', makeToolExec('other'), { isError: false, value: {} } as never)
    otherShell.reset.mockRejectedValueOnce(new Error('close failed'))
    await badCleanupCtx.fiber.dispose()
    await a3.dispose()
    await ctx.fiber.dispose()
  })
})
