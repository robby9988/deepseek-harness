/** Opt-in Windows desktop tools with separate managed Office STA and UIA helpers. */
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { desktopConfig, resolveDesktopConfig } from './config.ts'
import { WindowsDesktopError } from './error.ts'
import { registerDesktopTools } from './tools.ts'
import { assertCaptureServices, registerCaptureTools } from './capture-tools.ts'
import { registerOcrTools } from './ocr-tools.ts'
import { registerNotifications } from './notifications.ts'
import { registerDesktopDrive } from './desktop-drive.ts'
import { DesktopWorker } from './worker-client.ts'
import type { DesktopConfig, DesktopCapabilities, DesktopInvoke } from './types.ts'

/** Loader name for the optional Windows desktop connector. */
export const name = 'windows-desktop'
/** Services used for managed processes and model-facing tool registration. */
export const inject = ['tools', 'subprocess']
/** Settings validated before acquiring desktop access. */
export interface Config extends DesktopConfig {}
/** Loader settings schema; desktop writes are disabled by default. */
export const Config = desktopConfig

/**
 * Register installed desktop capabilities in the selected Windows execution world.
 * @param ctx - plugin context with local subprocess and tools services.
 * @param config - PowerShell path, operation budgets, and explicit mutation opt-in.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = resolveDesktopConfig(config)
  const lifecycle = new AbortController()
  const stop = (): void => { lifecycle.abort(new WindowsDesktopError('Windows desktop plugin unloaded.', 'WINDOWS_DESKTOP_DISPOSED')) }
  ctx.effect(() => stop)
  ctx.on('internal/plugin', (fiber) => {
    if (fiber === ctx.fiber && fiber.uid === null) stop()
  })
  const environment = await ctx.subprocess.terminalEnvironment(lifecycle.signal)
  if (environment.platform !== 'windows') {
    if (resolved.capture.enabled) throw new WindowsDesktopError('Window capture requires a Windows desktop execution world.', 'WINDOWS_DESKTOP_UNAVAILABLE')
    return
  }
  const hostNodeWorkers = ctx.subprocess.supportsHostNodeWorkers
  if ((resolved.ocr.enabled || resolved.notifications.enabled) && !hostNodeWorkers) {
    throw new WindowsDesktopError('Native desktop reads require host-local Node workers.', 'WINDOWS_DESKTOP_UNAVAILABLE')
  }
  if (resolved.capture.enabled) {
    if (!hostNodeWorkers) throw new WindowsDesktopError('Window capture requires host-local Node workers and the installed capture addon.', 'WINDOWS_DESKTOP_UNAVAILABLE')
    assertCaptureServices(ctx)
  }
  if (resolved.uia.enabled && resolved.uia.backend === 'native' && !hostNodeWorkers) {
    throw new WindowsDesktopError(
      'UI Automation requires a host-local subprocess provider with access to the installed native addon.',
      'WINDOWS_DESKTOP_UNAVAILABLE',
    )
  }

  const probe = new DesktopWorker(ctx.subprocess, resolved)
  ctx.effect(() => () => probe.dispose())
  let capabilities: DesktopCapabilities
  try {
    const value = await probe.request('capabilities', {}, lifecycle.signal)
    if (typeof value.excel !== 'boolean' || typeof value.word !== 'boolean' || typeof value.outlook !== 'boolean') {
      throw new WindowsDesktopError('Invalid Office capability response.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
    }
    capabilities = { excel: value.excel, word: value.word, outlook: value.outlook }
  } finally {
    await probe.dispose()
  }
  lifecycle.signal.throwIfAborted()

  async function probeUia(kind: 'uia' | 'uia-powershell'): Promise<void> {
    const uiaProbe = new DesktopWorker(ctx.subprocess, resolved, kind)
    ctx.effect(() => () => uiaProbe.dispose())
    try {
      const value = await uiaProbe.request('uia_capabilities', {}, lifecycle.signal)
      if (value.uia !== true) {
        throw new WindowsDesktopError(`Invalid ${kind === 'uia' ? 'native' : 'PowerShell'} UIA capability response.`, 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
      }
    } finally {
      await uiaProbe.dispose()
    }
    lifecycle.signal.throwIfAborted()
  }
  let uiaKind: 'uia' | 'uia-powershell' = resolved.uia.backend === 'powershell' || !hostNodeWorkers ? 'uia-powershell' : 'uia'
  if (resolved.uia.enabled) {
    try {
      await probeUia(uiaKind)
    } catch (error) {
      if (resolved.uia.backend !== 'auto' || uiaKind !== 'uia'
        || !(error instanceof WindowsDesktopError) || error.code !== 'WINDOWS_DESKTOP_UNAVAILABLE') throw error
      lifecycle.signal.throwIfAborted()
      uiaKind = 'uia-powershell'
      await probeUia(uiaKind)
    }
  }

  if (resolved.capture.enabled) {
    const captureProbe = new DesktopWorker(ctx.subprocess, resolved, 'capture')
    ctx.effect(() => () => captureProbe.dispose())
    try {
      const value = await captureProbe.request('capture_capabilities', {}, lifecycle.signal)
      if (value.capture !== true) throw new WindowsDesktopError('Invalid window capture capability response.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
    } finally {
      await captureProbe.dispose()
    }
    lifecycle.signal.throwIfAborted()
  }

  if (resolved.ocr.enabled) {
    const ocrProbe = new DesktopWorker(ctx.subprocess, resolved, 'ocr')
    ctx.effect(() => () => ocrProbe.dispose())
    try {
      const result = await ocrProbe.request('ocr_capabilities', {}, lifecycle.signal)
      if (result.ocr !== true) throw new WindowsDesktopError('Local OCR requires package identity and an installed Windows OCR language.', 'WINDOWS_DESKTOP_UNAVAILABLE')
    } finally { await ocrProbe.dispose() }
    lifecycle.signal.throwIfAborted()
  }
  await registerNotifications(ctx, resolved, lifecycle.signal)
  if (resolved.desktopDrive) registerDesktopDrive(ctx, {
    maxSnapshotBytes: resolved.maxResultBytes, snapshotTtlMs: resolved.uia.snapshotTtlMs,
  })

  const workers = new Map<Agent, Map<'office' | 'uia' | 'capture' | 'ocr', DesktopWorker>>()
  ctx.effect(() => async () => {
    const owned = [...workers.values()].flatMap(group => [...group.values()])
    const results = await Promise.allSettled(owned.map(worker => worker.dispose()))
    workers.clear()
    const errors: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason)
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Windows desktop workers did not all exit')
  })
  const invoke: DesktopInvoke = (operation, args, signal, owner) => {
    lifecycle.signal.throwIfAborted()
    let group = workers.get(owner)
    if (group === undefined) {
      group = new Map()
      workers.set(owner, group)
      const owned = group
      owner.ctx.effect(() => async () => {
        try {
          const outcomes = await Promise.allSettled([...owned.values()].map(worker => worker.dispose()))
          const failures: unknown[] = []
          for (const outcome of outcomes) if (outcome.status === 'rejected') failures.push(outcome.reason)
          if (failures.length > 0) throw new AggregateError(failures, 'Agent desktop workers did not all exit')
        } finally {
          if (workers.get(owner) === owned) workers.delete(owner)
        }
      })
    }
    const kind = operation.startsWith('uia_') ? 'uia' : operation.startsWith('capture_') ? 'capture' : operation.startsWith('ocr_') ? 'ocr' : 'office'
    let worker = group.get(kind)
    if (worker === undefined) {
      worker = new DesktopWorker(ctx.subprocess, resolved, kind === 'uia' ? uiaKind : kind)
      group.set(kind, worker)
    }
    return worker.request(operation, args, signal)
  }
  registerDesktopTools(ctx, resolved, capabilities, invoke, lifecycle.signal)
  registerCaptureTools(ctx, resolved, invoke, lifecycle.signal)
  registerOcrTools(ctx, resolved, invoke, lifecycle.signal)
}
