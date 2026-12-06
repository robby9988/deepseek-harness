/** Opt-in desktop tools with isolated, managed STA workers on Windows. */
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { desktopConfig, resolveDesktopConfig } from './config.ts'
import { WindowsDesktopError } from './error.ts'
import { registerDesktopTools } from './tools.ts'
import { DesktopWorker } from './worker-client.ts'
import type { DesktopConfig, DesktopCapabilities } from './types.ts'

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
  ctx.effect(() => () => { lifecycle.abort(new WindowsDesktopError('Windows desktop plugin unloaded.', 'WINDOWS_DESKTOP_DISPOSED')) })
  const environment = await ctx.subprocess.terminalEnvironment(lifecycle.signal)
  if (environment.platform !== 'windows') return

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

  const workers = new Map<Agent, DesktopWorker>()
  ctx.effect(() => async () => {
    const owned = [...workers.values()]
    const results = await Promise.allSettled(owned.map(worker => worker.dispose()))
    workers.clear()
    const errors: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason)
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Windows desktop workers did not all exit')
  })
  registerDesktopTools(ctx, resolved, capabilities, (operation, args, signal, owner) => {
    lifecycle.signal.throwIfAborted()
    let worker = workers.get(owner)
    if (worker === undefined) {
      worker = new DesktopWorker(ctx.subprocess, resolved)
      workers.set(owner, worker)
      const owned = worker
      owner.ctx.effect(() => async () => {
        try {
          await owned.dispose()
        } finally {
          if (workers.get(owner) === owned) workers.delete(owner)
        }
      })
    }
    return worker.request(operation, args, AbortSignal.any([signal, lifecycle.signal]))
  })
}
