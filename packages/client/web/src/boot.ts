/**
 * Web boot kernel. It owns only the module system, Cordis loader, and a
 * framework-free boot page; plugin composition and the renderer handoff are
 * `startClient` and `mountClient`. The dynamic UI renderer receives the mount
 * point once required entries activate while the remaining entries settle.
 * @module @deepseek-ai/dsh-client-web/src/boot
 */
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type {
  BootManifest, ClientModuleCreateOptions, ClientModuleSystem, DshWindow,
} from '@deepseek-ai/dsh-client-modules/client'
import { startClient } from './boot-client.ts'
import { BootPage } from './boot-page.ts'
import { mountClient } from './mount.ts'
import { getStaticModules } from './seed.ts'
import { installWindowDragRecall } from './window-drag/recall.ts'
import './base.css'

/** Module transport hook replaced by jsdom tests. */
export type BootSeams = Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'>

/** Browser boot entry consumed by `apps/web`. */
export class AppWebEntry {
  private readonly container: HTMLElement
  private readonly seams: BootSeams | undefined
  private readonly page: BootPage
  private ctx: Context | undefined
  private stopDragRecall: (() => void) | undefined
  private mountScope: Fiber | undefined
  private modules: ClientModuleSystem | undefined
  private manifest!: BootManifest
  private readonly shutdown = new AbortController()
  private readonly closed = Promise.withResolvers<void>()
  private running: Promise<void> | undefined
  private disposal: Promise<void> | undefined

  /**
   * Draw the boot page; {@link run} starts the loader.
   * @param container - Application mount point.
   * @param seams - Optional module transport replacement.
   */
  constructor(container: HTMLElement, seams?: BootSeams) {
    this.container = container
    this.seams = seams
    this.page = new BootPage(container)
  }

  /**
   * Mount once required entries activate, while optional entries continue loading.
   * Repeated calls share this startup. A disposed entry never starts again.
   * Required-entry failures retain the boot page; optional failures stay in the entry diagnostics.
   * @param onFailure - Optional carrier-owned fatal presentation; keeps the boot page visible.
   * @returns Resolves after full-roster settlement or failure reporting, which may follow application mount.
   */
  run(onFailure?: (reason: unknown) => void): Promise<void> {
    if (this.isStopped()) return Promise.resolve()
    return this.running ??= this.start(onFailure)
  }

  private async start(onFailure?: (reason: unknown) => void): Promise<void> {
    const started = performance.now()
    try {
      // Boot-readiness gate: whichever bootstrap applies the injection table
      // settles this deferred once every row has taken effect — the served
      // index resolves it in the rendered tail, so the await returns on the
      // next microtask; an asynchronous bootstrap resolves it after its last
      // row, or rejects it into the failure rendering below. An absent global
      // means no bootstrap owns the document and there is nothing to wait for.
      const injections = (globalThis as { __DSH_BOOT_READY__?: { promise: Promise<void> } }).__DSH_BOOT_READY__?.promise
      await Promise.race([injections, this.closed.promise])
      if (this.isStopped()) return
      const win = globalThis as DshWindow
      const moduleLoader = win.__ModuleLoader__
      if (moduleLoader === undefined) {
        throw new Error('web boot: window.__ModuleLoader__ bootstrap facade is missing')
      }
      // A pre-injected transport (the worker preview page) owns bundle and asset
      // bytes; its loadBundle and resolveAsset are the defaults and explicit seams still win. The global
      // is `ClientTransportHooks`, owned by @deepseek-ai/dsh-client-connection;
      // this structural slice reads two optional members without adding a
      // package edge.
      const transport = (globalThis as {
        __DSH_TRANSPORT__?: Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'>
      }).__DSH_TRANSPORT__
      const modules = moduleLoader.create({
        boot: win.__DSH_BOOT__,
        staticModules: getStaticModules(),
        ...transport?.loadBundle === undefined ? {} : { loadBundle: transport.loadBundle },
        ...transport?.resolveAsset === undefined ? {} : { resolveAsset: transport.resolveAsset },
        ...this.seams,
      })
      this.modules = modules
      this.manifest = modules.manifest

      const prefetching = this.prefetchImmediateTier(modules)
      const ctx = new Context()
      this.ctx = ctx
      this.page.setTotal(this.manifest.plugins.length)
      await prefetching
      if (this.isStopped()) return
      const boot = await startClient({
        ctx,
        modules,
        manifest: this.manifest,
        signal: this.shutdown.signal,
        // Entry readiness and the final audit share the required-entry policy; optional failures stay out of the boot page.
        onEntryState: (name, state) => {
          if (state !== 'failed') this.page.setState(name, state)
        },
      })
      // The shell owns the one watcher that keeps Electron's window drag rects in
      // step with the rows that own them (electron#32341), so no chrome row has to
      // know that trap. It installs before the first mount, so the surface the
      // renderer draws is the one the first frame measures.
      const mounted = boot.ready.then(async () => {
        if (this.isStopped()) return
        performance.measure('dsh:client-required-ready', { start: started })
        this.stopDragRecall = installWindowDragRecall({ document: this.container.ownerDocument })
        this.mountScope = ctx.plugin({ apply: (scope: Context) => mountClient(scope, this.container) })
        await this.mountScope.await()
      })
      await Promise.all([mounted, boot.settled])
      if (!this.isStopped()) performance.measure('dsh:client-settled', { start: started })
    } catch (reason) {
      if (this.isStopped()) return
      console.error(reason)
      this.stopDragRecall?.()
      this.stopDragRecall = undefined
      try { await this.mountScope?.dispose() } catch (cleanupError) { console.error(cleanupError) }
      this.mountScope = undefined
      if (this.isStopped()) return
      this.page.restore()
      if (onFailure !== undefined) onFailure(reason)
      else this.page.fail(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** Dispose the client plugin tree and whichever page owns the mount point. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.shutdown.abort()
    this.closed.resolve()
    return this.disposal = this.stop()
  }

  /** Whether the carrier has requested teardown. */
  private isStopped(): boolean {
    return this.shutdown.signal.aborted
  }

  private async stop(): Promise<void> {
    this.stopDragRecall?.()
    this.stopDragRecall = undefined
    const ctx = this.ctx
    this.ctx = undefined
    this.mountScope = undefined
    try {
      if (ctx !== undefined) await ctx.fiber.dispose()
    } finally {
      try {
        await this.modules?.dispose()
      } finally {
        try { await this.running } finally { this.page.dispose() }
      }
    }
  }

  /** Prefetch stage-one bundles and their dynamic requests before concurrent plugin imports. */
  private async prefetchImmediateTier(modules: ClientModuleSystem): Promise<void> {
    await Promise.all(this.manifest.plugins
      .filter(row => row.immediately)
      .map(row => modules.prefetch(row.id).catch((_prefetchError: unknown) => {
        // Prefetch only starts transport early; the Loader import retries and reports this bundle failure.
      })))
  }
}
