/** Agent-owned `device_inspect` observations mirrored as a read-only `desktop:` PowerShell namespace. @module */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import type { PersistentPwshCommand } from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { desktopDriveInstallScript, desktopDriveUpdateScript } from './desktop-drive-script.ts'

/** Shared retention limits enforced when mirroring accepted `device_inspect` snapshots. */
export interface DesktopDriveOptions {
  /** Maximum UTF-8 bytes of one mirrored snapshot JSON document. */
  readonly maxSnapshotBytes: number
  /** Maximum lifetime of one mirrored snapshot in milliseconds. */
  readonly snapshotTtlMs: number
}

interface Observation {
  readonly json: string
  readonly handle: string
  readonly expiresAt: number
}

interface Shell {
  readonly owner: Agent
  readonly reset: PersistentPwshCommand['reset']
  observation: Observation | undefined
}

async function synchronizeScript(
  run: PersistentPwshCommand,
  script: string,
  signal: AbortSignal,
  install: boolean,
  expiresAt?: number,
): Promise<string> {
  const execute = install ? run.initialize.bind(run) : run.synchronize.bind(run)
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  const variable = `__dsh_desktop_${randomUUID().replaceAll('-', '')}`
  await execute(`$global:${variable} = ''`, signal)
  try {
    for (let offset = 0; offset < encoded.length; offset += 2048) {
      signal.throwIfAborted()
      await execute(`$global:${variable} += '${encoded.slice(offset, offset + 2048)}'`, signal)
    }
    const remaining = expiresAt === undefined ? '' : ` ${Math.max(0, Math.floor(expiresAt - performance.now()))}`
    return await execute(
      `if ($global:${variable}.Length -ne ${encoded.length}) { throw 'Desktop synchronization was incomplete' }; & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($global:${variable}))))${remaining}`,
      signal,
    )
  } finally {
    if (!signal.aborted && !run.signal.aborted) {
      await execute(`Remove-Variable -Name '${variable}' -Scope Global -ErrorAction SilentlyContinue`, signal)
    }
  }
}

function readWindowHandle(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const target: unknown = Reflect.get(value, 'target')
  if (typeof target !== 'object' || target === null || Array.isArray(target)) return undefined
  const win32: unknown = Reflect.get(target, 'win32')
  if (typeof win32 !== 'object' || win32 === null || Array.isArray(win32)) return undefined
  const handle: unknown = Reflect.get(win32, 'windowHandle')
  if (typeof handle !== 'string' || !/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(handle)) return undefined
  const parsed = BigInt(handle)
  if (parsed <= 0n || parsed > 0xffffffffffffffffn) return undefined
  return String(parsed)
}

/**
 * Mirror accepted `device_inspect` results into the caller's persistent PowerShell `desktop:` drive.
 * @param ctx - plugin context; disposal resets owned PowerShell sessions.
 * @param options - maximum snapshot JSON bytes and snapshot lifetime.
 */
export function registerDesktopDrive(ctx: Context, options: DesktopDriveOptions): void {
  const observations = new Map<Agent, Observation>()
  const shells = new Map<TerminalSessionId, Shell>()
  const owners = new Map<Agent, () => void | Promise<void>>()
  const lifetime = new AbortController()
  const own = (owner: Agent): void => {
    if (owners.has(owner)) return
    owners.set(owner, owner.ctx.effect(() => async () => {
      observations.delete(owner)
      owners.delete(owner)
      for (const [id, shell] of [...shells]) {
        if (shell.owner !== owner) continue
        shells.delete(id)
        await shell.reset('Desktop drive owner was disposed')
      }
    }, 'desktop-drive owner'))
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    observations.clear()
    const results = await Promise.allSettled([...shells.values()].map(shell => shell.reset('Desktop drive was unloaded')))
    shells.clear()
    const cleanups = [...owners.values()]
    owners.clear()
    results.push(...await Promise.allSettled(cleanups.map(async (dispose) => { await dispose() })))
    const failures: unknown[] = []
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
    if (failures.length > 0) throw new AggregateError(failures, 'Desktop drive shell cleanup failed')
  }, 'desktop-drive sessions')
  ctx.on('tools/result', (exec, result) => {
    const owner = exec.agent
    if (owner === undefined || (exec.name !== 'device_inspect' && exec.name !== 'device_act')) return
    observations.delete(owner)
    if (exec.name !== 'device_inspect' || result.isError) return
    const handle = readWindowHandle(result.value)
    if (handle === undefined) return
    const json = JSON.stringify(result.value)
    if (Buffer.byteLength(json, 'utf8') > options.maxSnapshotBytes) return
    own(owner)
    observations.set(owner, { json, handle, expiresAt: performance.now() + options.snapshotTtlMs })
  })
  ctx.on('pwsh-persistent/session-close', (owner, id) => {
    if (shells.get(id)?.owner === owner) shells.delete(id)
    return Promise.resolve()
  })
  ctx.on('pwsh-persistent/command', async (run, next) => {
    lifetime.signal.throwIfAborted()
    own(run.owner)
    if (!shells.has(run.sessionId)) {
      if (!run.fresh) {
        await run.reset('PowerShell restarted to install the desktop drive')
        return 'PowerShell was restarted to enable desktop:. Retry the command in the new session.'
      }
      const installed = await synchronizeScript(run, desktopDriveInstallScript(), lifetime.signal, true)
      if (!installed.split(/\r?\n/).includes('DSH_DESKTOP_DRIVE_READY')) {
        await run.reset('The desktop drive could not be installed')
        return 'The desktop: provider is unavailable. Continue with the device_inspect and device_act tools.'
      }
      shells.set(run.sessionId, { owner: run.owner, reset: reason => run.reset(reason), observation: undefined })
    }
    const shell = shells.get(run.sessionId)
    /* v8 ignore next -- shell is inserted synchronously above when absent; reachable only if deleted mid-await during install. */
    if (shell === undefined) throw new Error('The desktop drive session was disposed before synchronization')
    const observation = observations.get(run.owner)
    const remaining = observation === undefined ? 0 : Math.max(0, Math.floor(observation.expiresAt - performance.now()))
    if (remaining === 0) observations.delete(run.owner)
    if (shell.observation !== observation || (remaining === 0 && shell.observation !== undefined)) {
      const update = async (value: Observation | undefined, ttl: number): Promise<boolean> => {
        const output = await synchronizeScript(
          run, desktopDriveUpdateScript(value?.json, value?.handle, ttl), lifetime.signal, false, value?.expiresAt,
        )
        return output.split(/\r?\n/).includes('DSH_DESKTOP_DRIVE_UPDATED')
      }
      try {
        if (!await update(observation, remaining)) {
          await run.reset('Desktop drive synchronization failed')
          return 'PowerShell was restarted because desktop: synchronization failed. Retry after calling device_inspect.'
        }
        shell.observation = remaining > 0 ? observation : undefined
        if (observations.get(run.owner) !== observation || (observation !== undefined && observation.expiresAt <= performance.now())) {
          if (!await update(undefined, 0)) {
            await run.reset('A superseded desktop observation could not be cleared')
            return 'PowerShell was restarted because desktop: became stale. Call device_inspect before retrying.'
          }
          shell.observation = undefined
        }
      } catch (cause) {
        try { await run.reset('Desktop drive synchronization was interrupted') } catch (cleanup) {
          throw new AggregateError([cause, cleanup], 'Desktop synchronization and shell cleanup failed')
        }
        throw cause
      }
    }
    return next()
  })
}
