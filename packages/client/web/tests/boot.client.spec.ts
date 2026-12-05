// @vitest-environment jsdom
import { performance as browserTiming } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import * as modulesClient from '@deepseek-ai/dsh-client-modules/client'
import type {
  ClientBundleRegistration, ClientModuleCreateOptions, ClientModuleLoaderTarget, DshWindow,
  WebBootEntry,
} from '@deepseek-ai/dsh-client-modules/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppWebEntry } from '../src/boot.ts'

// Startup tests supply their module graph explicitly; compiled seed validation belongs to built-artifact tests.
vi.mock('../src/seed.ts', () => ({
  getStaticModules: (): ClientModuleCreateOptions['staticModules'] => [],
}))

const MODULES_ID = '@deepseek-ai/dsh-client-modules'
const REQUIRED_ID = '@deepseek-ai/dsh-client-ui-chat'
const RENDERER_ID = '@deepseek-ai/dsh-client-ui-renderer'
const PROVIDER_CLIENT_ID = 'provider/client'
const RUNTIME_CLIENT_ID = 'runtime/client'
const win = globalThis as DshWindow
const transportGlobal = globalThis as {
  __DSH_TRANSPORT__?: { loadBundle(url: string): Promise<void>; resolveAsset?(reference: string): string }
}
const moduleFace = modulesClient as Record<string, unknown>

// jsdom omits User Timing; use the native implementation of the browser API.
beforeEach(() => { vi.stubGlobal('performance', browserTiming) })

afterEach(() => {
  vi.restoreAllMocks()
  browserTiming.clearMeasures('dsh:client-required-ready')
  browserTiming.clearMeasures('dsh:client-settled')
  vi.unstubAllGlobals()
  delete win.__DSH_BOOT__
  delete win.__ModuleLoader__
  delete transportGlobal.__DSH_TRANSPORT__
  document.body.innerHTML = ''
})

/** Install the stable facade shape that the Host injects before AppWebEntry runs. */
function installFacade(
  create?: (options: ClientModuleCreateOptions) => modulesClient.ClientModuleSystem,
): ClientModuleLoaderTarget {
  const pendingQueue: ClientBundleRegistration[] = []
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue,
    load: (registration) => { pendingQueue.push(registration) },
    create: create ?? (options => modulesClient.createClientModuleSystem(target, {
      id: MODULES_ID,
      exports: moduleFace,
    }, options)),
  }
  win.__ModuleLoader__ = target
  return target
}

async function expectBootFailure(setup: () => void, message: string): Promise<void> {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const container = document.createElement('div')
  document.body.append(container)
  setup()
  const entry = new AppWebEntry(container)
  await entry.run()
  expect(container.textContent).toContain(message)
  expect(error).toHaveBeenCalledOnce()
  await entry.dispose()
}

describe('bootstrap failure rendering', () => {
  it('leaves the loading page visible when a carrier owns fatal presentation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    const entry = new AppWebEntry(container)
    const failure = vi.fn()
    await entry.run(failure)
    expect(failure).toHaveBeenCalledWith(new Error('web boot: window.__ModuleLoader__ bootstrap facade is missing'))
    expect(container.textContent).toContain('Loading plugins')
    expect(container.textContent).not.toContain('Failed to load plugins')
    expect(container.querySelector('[data-dsh-boot-spinner]')).not.toBeNull()
    await entry.dispose()
  })

  it.each([false, true])('routes failed required plugin activation with carrier presentation=%s', async (carrier) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    win.__DSH_BOOT__ = {
      rev: 'graph',
      entries: [{ id: REQUIRED_ID, url: '/broken.js', rev: '1' }],
      batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: [REQUIRED_ID] }],
    }
    const entry = new AppWebEntry(container, {
      loadBundle: async () => {
        target.load({ id: REQUIRED_ID, factory: () => ({ apply() { throw new Error('plugin activation failed') } }) })
      },
    })
    const report = vi.fn<(reason: unknown) => void>()
    try {
      await entry.run(carrier ? report : undefined)
      if (carrier) {
        expect(report).toHaveBeenCalledOnce()
        expect(String(report.mock.calls[0]![0])).toContain(`${REQUIRED_ID} (required): failed: Error: plugin activation failed`)
        expect(container.querySelector('[data-dsh-boot-spinner]')).not.toBeNull()
        expect(container.textContent).not.toContain('Failed to load plugins')
      } else {
        expect(report).not.toHaveBeenCalled()
        expect(container.textContent).toContain('Failed to load plugins')
        expect(container.textContent).toContain(`${REQUIRED_ID} (required): failed: Error: plugin activation failed`)
      }
    } finally {
      await entry.dispose()
    }
  })

  it.each([false, true])('mounts past a failed optional plugin without a failure report with carrier presentation=%s', async (carrier) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    const entries: WebBootEntry[] = [
      { id: 'broken', url: '/broken.js', rev: '1' },
      { id: 'renderer', url: '/renderer.js', rev: '1' },
    ]
    win.__DSH_BOOT__ = {
      rev: 'graph',
      entries,
      batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: entries.map(row => row.id) }],
    }
    const mounted = vi.fn<(element: HTMLElement) => () => void>(() => () => {})
    const entry = new AppWebEntry(container, {
      loadBundle: async () => {
        target.load({ id: 'broken', factory: () => ({ apply() { throw new Error('plugin activation failed') } }) })
        target.load({
          id: 'renderer',
          factory: () => ({ apply: (ctx: Context) => { ctx.reflect.provide('uiRenderer', { mount: mounted }) } }),
        })
      },
    })
    const report = vi.fn<(reason: unknown) => void>()
    try {
      await entry.run(carrier ? report : undefined)
      expect(mounted).toHaveBeenCalledExactlyOnceWith(container)
      expect(report).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledExactlyOnceWith('web boot: warning: 1 entry did not activate\nbroken: failed: Error: plugin activation failed')
      expect(container.textContent).not.toContain('Failed to load plugins')
    } finally {
      await entry.dispose()
    }
  })

  it('renders a missing bootstrap facade', async () => {
    await expectBootFailure(
      () => { delete win.__ModuleLoader__ },
      'window.__ModuleLoader__ bootstrap facade is missing',
    )
  })

  it('renders a create failure owned by the facade', async () => {
    await expectBootFailure(() => {
      installFacade(() => { throw new Error('facade create failed') })
    }, 'facade create failed')
  })

  it('renders a malformed boot manifest', async () => {
    await expectBootFailure(() => {
      installFacade()
      delete win.__DSH_BOOT__
    }, 'window.__DSH_BOOT__ is missing or not an object')
  })

  it('renders a module-system construction failure', async () => {
    await expectBootFailure(() => {
      installFacade()
      const duplicate = { id: 'duplicate', url: '/duplicate/client.js', rev: '1' }
      win.__DSH_BOOT__ = {
        rev: 'graph',
        entries: [duplicate, duplicate],
        batches: [{ phase: 'application', url: '/batch.js', rev: 'batch', entries: ['duplicate'] }],
      }
    }, 'duplicate graph entry "duplicate"')
  })
})

describe('plugin activation', () => {
  it.each([false, true])('mounts the required UI before an optional activation settles (failure=%s)', async (fail) => {
    const optional = Promise.withResolvers<undefined>()
    const mounted = Promise.withResolvers<undefined>()
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    const entries: WebBootEntry[] = [
      { id: 'optional', url: '/optional.js', rev: '1' },
      { id: REQUIRED_ID, url: '/chat.js', rev: '1' },
      { id: RENDERER_ID, url: '/renderer.js', rev: '1' },
    ]
    win.__DSH_BOOT__ = {
      rev: 'graph', entries,
      batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: entries.map(row => row.id) }],
    }
    const unmount = vi.fn()
    const entry = new AppWebEntry(container, {
      loadBundle: async () => {
        target.load({ id: 'optional', factory: () => ({ apply: async () => {
          await optional.promise
          if (fail) throw new Error('optional activation failed')
        } }) })
        target.load({ id: REQUIRED_ID, factory: () => ({ apply: () => {} }) })
        target.load({ id: RENDERER_ID, factory: () => ({ apply: (ctx: Context) => {
          ctx.reflect.provide('uiRenderer', { mount: (element: HTMLElement) => {
            element.textContent = 'usable application'
            mounted.resolve(undefined)
            return unmount
          } })
        } }) })
      },
    })
    const report = vi.fn()
    const timings: string[] = []
    const measurement = vi.fn((name: string) => { timings.push(name) })
    const originalMeasure = Object.getOwnPropertyDescriptor(performance, 'measure')
    Object.defineProperty(performance, 'measure', { configurable: true, value: measurement })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const startup = entry.run(report)
    expect(entry.run(report)).toBe(startup)
    let settled = false
    const completion = startup.then(() => { settled = true })
    try {
      await mounted.promise
      expect(container.textContent).toBe('usable application')
      expect(settled).toBe(false)
      expect(timings).toEqual(['dsh:client-required-ready'])
      optional.resolve(undefined)
      await completion
      expect(report).not.toHaveBeenCalled()
      expect(container.textContent).toBe('usable application')
      expect(timings).toEqual(['dsh:client-required-ready', 'dsh:client-settled'])
    } finally {
      optional.resolve(undefined)
      await completion
      await entry.dispose()
      if (originalMeasure === undefined) Reflect.deleteProperty(performance, 'measure')
      else Object.defineProperty(performance, 'measure', originalMeasure)
    }
    expect(unmount).toHaveBeenCalledOnce()
  })

  it('serializes a renderer hot replacement behind initial activation and remounts once', async () => {
    const optional = Promise.withResolvers<undefined>()
    const mounted = Promise.withResolvers<undefined>()
    const container = document.createElement('div')
    document.body.append(container)
    let modules!: modulesClient.ClientModuleSystem
    const target = installFacade(options => modules = modulesClient.createClientModuleSystem(target, {
      id: MODULES_ID, exports: moduleFace,
    }, options))
    const entries: WebBootEntry[] = [
      { id: RENDERER_ID, url: '/renderer.js?rev=1', rev: '1' },
      { id: 'optional', url: '/optional.js?rev=1', rev: '1' },
    ]
    win.__DSH_BOOT__ = {
      rev: 'graph', entries,
      batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: entries.map(row => row.id) }],
    }
    const events: string[] = []
    const renderer = (revision: string): ClientBundleRegistration => ({ id: RENDERER_ID, factory: () => ({
      apply: (ctx: Context) => {
        ctx.reflect.provide('uiRenderer', { mount: (element: HTMLElement) => {
          events.push(`mount ${revision}`)
          element.textContent = revision
          mounted.resolve(undefined)
          return () => { events.push(`unmount ${revision}`); element.replaceChildren() }
        } })
      },
    }) })
    const loaded: string[] = []
    const entry = new AppWebEntry(container, {
      loadBundle: async (url) => {
        loaded.push(url)
        if (url === '/application.js') {
          target.load(renderer('1'))
          target.load({ id: 'optional', factory: () => ({ apply: async () => { await optional.promise } }) })
        } else {
          expect(url).toBe('/renderer.js?rev=2')
          target.load(renderer('2'))
        }
      },
    })
    const report = vi.fn()
    const startup = entry.run(report)
    let replacing: Promise<void> | undefined
    try {
      await mounted.promise
      replacing = modules.entries.reload(RENDERER_ID, '2')
      expect(loaded).toEqual(['/application.js'])
      expect(events).toEqual(['mount 1'])
      optional.resolve(undefined)
      await Promise.all([startup, replacing])
      expect(report).not.toHaveBeenCalled()
      expect(container.textContent).toBe('2')
      expect(events).toEqual(['mount 1', 'unmount 1', 'mount 2'])
    } finally {
      optional.resolve(undefined)
      await Promise.all([startup, replacing])
      await entry.dispose()
    }
    expect(events.at(-1)).toBe('unmount 2')
  })

  it('restores a visible failure if a required entry becomes inactive after the early mount', async () => {
    const optional = Promise.withResolvers<undefined>()
    const mounted = Promise.withResolvers<undefined>()
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    const entries: WebBootEntry[] = [
      { id: REQUIRED_ID, url: '/chat.js', rev: '1' },
      { id: RENDERER_ID, url: '/renderer.js', rev: '1' },
      { id: 'optional', url: '/optional.js', rev: '1' },
    ]
    win.__DSH_BOOT__ = {
      rev: 'graph', entries,
      batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: entries.map(row => row.id) }],
    }
    let required!: Context
    const unmount = vi.fn(() => { container.replaceChildren() })
    const entry = new AppWebEntry(container, {
      loadBundle: async () => {
        target.load({ id: REQUIRED_ID, factory: () => ({ apply: (ctx: Context) => { required = ctx } }) })
        target.load({ id: 'optional', factory: () => ({ apply: async () => { await optional.promise } }) })
        target.load({ id: RENDERER_ID, factory: () => ({ apply: (ctx: Context) => {
          ctx.reflect.provide('uiRenderer', { mount: () => {
            container.textContent = 'application'
            mounted.resolve(undefined)
            return unmount
          } })
        } }) })
      },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const startup = entry.run()
    try {
      await mounted.promise
      await required.fiber.dispose()
      optional.resolve(undefined)
      await startup
      expect(unmount).toHaveBeenCalledOnce()
      expect(container.textContent).toContain('Failed to load plugins')
      expect(container.textContent).toContain(`${REQUIRED_ID} (required): disposed`)
    } finally {
      optional.resolve(undefined)
      await startup
      await entry.dispose()
    }
  })

  it('prefetches a parser-loaded immediate row through the injected bundle transport', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    const entries: WebBootEntry[] = [
      { id: 'consumer', url: '/consumer.js', rev: '1' },
      {
        id: 'runtime',
        url: '/runtime.js',
        rev: '1',
        external: [PROVIDER_CLIENT_ID],
        immediately: true,
      },
      { id: 'provider', url: '/provider.js', rev: '1' },
      { id: 'renderer', url: '/renderer.js', rev: '1' },
    ]
    const applicationUrl = '/application.js'
    win.__DSH_BOOT__ = {
      rev: 'graph',
      entries,
      batches: [{ phase: 'application', url: applicationUrl, rev: 'batch', entries: entries.map(row => row.id) }],
    }
    const loaded: string[] = []
    const registrations: ClientBundleRegistration[] = [
      {
        id: 'consumer',
        factory: require => ({
          apply: () => {
            expect((require(RUNTIME_CLIENT_ID) as { marker: string }).marker).toBe('provider')
            // The transport's asset resolver reaches every bundle factory.
            expect((require(PROVIDER_CLIENT_ID) as { asset: string }).asset).toBe('blob:plugins/provider/assets/a.svg')
          },
        }),
      },
      {
        id: 'provider',
        factory: require => ({ apply: () => {}, marker: 'provider', asset: require.asset('plugins/provider/assets/a.svg') }),
      },
      {
        id: 'runtime',
        factory: require => ({
          apply: () => {},
          marker: (require(PROVIDER_CLIENT_ID) as { marker: string }).marker,
        }),
      },
      {
        id: 'renderer',
        factory: () => ({
          apply: (ctx: Context) => {
            ctx.reflect.provide('uiRenderer', { mount: () => () => {} })
          },
        }),
      },
    ]
    transportGlobal.__DSH_TRANSPORT__ = {
      resolveAsset: reference => `blob:${reference}`,
      loadBundle: async (url) => {
        loaded.push(url)
        if (url !== applicationUrl) throw new Error(`missing fixture batch ${url}`)
        for (const registration of registrations) target.load(registration)
      },
    }

    const entry = new AppWebEntry(container)
    await entry.run()

    expect(loaded).toEqual([applicationUrl])
    await entry.dispose()
  })

  it('accepts a modules-dependent row listed before the modules row', async () => {
    const events: string[] = []
    const container = document.createElement('div')
    document.body.append(container)
    const target = installFacade()
    const entries: WebBootEntry[] = [
      { id: 'consumer', url: '/consumer.js', rev: '1' },
      { id: MODULES_ID, url: '/modules.js', rev: '1' },
      { id: 'renderer', url: '/renderer.js', rev: '1' },
    ]
    win.__DSH_BOOT__ = {
      rev: 'graph',
      entries,
      batches: [{
        phase: 'application',
        url: '/application.js',
        rev: 'batch',
        entries: entries.map(row => row.id),
      }],
    }
    const registrations = new Map<string, ClientBundleRegistration>([
      ['/consumer.js', {
        id: 'consumer',
        factory: () => ({
          inject: ['modules'],
          apply: (ctx: Context) => {
            expect(ctx.modules).toBeDefined()
            events.push('consumer')
          },
        }),
      }],
      ['/renderer.js', {
        id: 'renderer',
        factory: () => ({
          apply: (ctx: Context) => {
            ctx.reflect.provide('uiRenderer', {
              mount: (element: HTMLElement) => {
                events.push('mount')
                element.textContent = 'mounted'
                return () => {}
              },
            })
          },
        }),
      }],
    ])
    const entry = new AppWebEntry(container, {
      loadBundle: async (url) => {
        if (url !== '/application.js') throw new Error(`missing fixture batch ${url}`)
        for (const registration of registrations.values()) target.load(registration)
      },
    })

    await entry.run()

    expect(target.mode).toBe('live')
    expect(events).toEqual(expect.arrayContaining(['consumer', 'mount']))
    expect(events).toHaveLength(2)
    expect(container.textContent).toBe('mounted')
    await entry.dispose()
  })
})

it('draws the shared boot page before Host injections and resumes without replacing the document', async () => {
  const gate = Promise.withResolvers<undefined>()
  vi.stubGlobal('__DSH_BOOT_READY__', gate)
  const container = document.createElement('div')
  document.body.append(container)
  const create = vi.fn(() => { throw new Error('injections consumed') })
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const entry = new AppWebEntry(container)
  const boot = entry.run()
  try {
    const page = container.querySelector('[data-dsh-boot]')
    const spinner = container.querySelector('[data-dsh-boot-spinner]')
    expect(spinner).not.toBeNull()
    await Promise.resolve(undefined)
    expect(create).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    installFacade(create)
    gate.resolve(undefined)
    await boot
    expect(create).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-dsh-boot]')).toBe(page)
    expect(container.textContent).toContain('injections consumed')
  } finally {
    gate.resolve(undefined)
    await boot
    await entry.dispose()
    vi.unstubAllGlobals()
  }
})

it('disposes before Host injections settle and prevents a late restart', async () => {
  const gate = Promise.withResolvers<undefined>()
  vi.stubGlobal('__DSH_BOOT_READY__', gate)
  const create = vi.fn(() => { throw new Error('must not start') })
  installFacade(create)
  const container = document.createElement('div')
  document.body.append(container)
  const entry = new AppWebEntry(container)
  const startup = entry.run()
  try {
    const disposal = entry.dispose()
    expect(entry.dispose()).toBe(disposal)
    await Promise.all([disposal, startup])
    expect(container.textContent).toBe('')
    gate.resolve(undefined)
    await entry.run()
    expect(create).not.toHaveBeenCalled()
  } finally {
    gate.resolve(undefined)
    await startup
    await entry.dispose()
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('waits for an outstanding bundle transport on disposal without mounting its late renderer (prefetch=%s)', async (immediately) => {
  const entered = Promise.withResolvers<undefined>()
  const download = Promise.withResolvers<undefined>()
  const container = document.createElement('div')
  document.body.append(container)
  const target = installFacade()
  const entries: WebBootEntry[] = [{ id: RENDERER_ID, url: '/renderer.js', rev: '1', immediately }]
  win.__DSH_BOOT__ = {
    rev: 'graph', entries,
    batches: [{ phase: 'application', url: '/application.js', rev: '1', entries: [RENDERER_ID] }],
  }
  const mount = vi.fn(() => () => {})
  const entry = new AppWebEntry(container, {
    loadBundle: async () => {
      entered.resolve(undefined)
      await download.promise
      target.load({ id: RENDERER_ID, factory: () => ({ apply: (ctx: Context) => {
        ctx.reflect.provide('uiRenderer', { mount })
      } }) })
    },
  })
  const report = vi.fn()
  const startup = entry.run(report)
  await entered.promise
  let disposed = false
  const disposal = entry.dispose().then(() => { disposed = true })
  try {
    expect(disposed).toBe(false)
    download.resolve(undefined)
    await Promise.all([startup, disposal])
    expect(mount).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')
  } finally {
    download.resolve(undefined)
    await Promise.all([startup, disposal])
  }
})
