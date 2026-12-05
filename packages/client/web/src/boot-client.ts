/**
 * Production client composition without the page: mount the Loader over a
 * module system, separate required-entry readiness from full activation,
 * and audit the settled tree. Page and test carriers share this composition.
 * @module @deepseek-ai/dsh-client-web/src/boot-client
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import Loader, { type Entry } from '@deepseek-ai/cordis-plugin-loader'
import type { BootManifest, ClientModuleLoader } from '@deepseek-ai/dsh-client-modules/client'
import { FIBER_STATE, STATE_LABELS } from './loader-status.ts'

/** Entry state label as the boot page renders it. */
export type EntryStateLabel = (typeof STATE_LABELS)[keyof typeof STATE_LABELS] | 'loading' | 'failed'

/**
 * Entry names whose presence defines a usable Web client.
 *
 * The list is global rather than page or profile metadata. A name absent from
 * the boot manifest does not affect startup; a listed entry that is present
 * must activate. The list covers the module system, Session control, the
 * renderer and application frame, the Session view with its sidebar, and the
 * Session status table those views read through `useSessionStatus`. It is
 * the minimum fatal set: an entry that a listed entry waits on leaves it
 * inactive, so that entry's failure also rejects startup.
 */
const requiredClientEntryNames = new Set<string>([
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar',
])

/** Inputs of {@link bootClient}. */
export interface ClientBootOptions {
  /** Fresh root Context that will own the plugin tree. */
  readonly ctx: Context
  /** Module system installed as `loader.internal`. */
  readonly modules: ClientModuleLoader
  /** Parsed manifest whose `plugins` rows become Loader entries (entry name = row id). */
  readonly manifest: BootManifest
  /** Per-entry state reporting (the boot page); omitted when no one renders progress. */
  readonly onEntryState?: (name: string, state: EntryStateLabel) => void
  /** Carrier shutdown cancels readiness; when absent, disposing the owning Context still cancels it. */
  readonly signal?: AbortSignal
}

/**
 * Initial readiness and completion owned by the same Loader tree.
 * Both promises must be observed; Context teardown awaits the entry owner's in-flight work.
 */
export interface ClientBoot {
  /** Resolves when all present required entries are active, or after settlement for a roster with no required entries. */
  readonly ready: Promise<void>
  /** Resolves after every initial entry settles and the complete activation audit succeeds. */
  readonly settled: Promise<void>
}

/**
 * Compose and audit every initial entry. This complete-roster form is used by
 * callers that need all optional registrations before inspecting the tree.
 * @param options - context, module system, manifest, optional progress sink.
 * @returns resolves after the audit accepts the tree, including after optional-entry warnings;
 * rejects with the audit report when a required entry is inactive.
 */
export async function bootClient(options: ClientBootOptions): Promise<void> {
  const boot = await startClient(options)
  await boot.settled
  await boot.ready
}

/**
 * Start all configured entries with required packages and their declared dependency closure first.
 * Required service activation determines readiness; unrelated imports and activations continue under
 * Client Entries, so a provider omitted from package metadata can still satisfy a required consumer.
 * Optional failures remain in entry diagnostics and never reject readiness on their own.
 * @param options - Owned Context, module table, complete manifest and optional progress/cancellation hooks.
 * @returns Required-entry readiness and full-roster settlement, without waiting for either.
 */
export async function startClient(options: ClientBootOptions): Promise<ClientBoot> {
  const { ctx, manifest, onEntryState } = options
  options.signal?.throwIfAborted()
  await ctx.plugin(Loader)
  options.signal?.throwIfAborted()
  const loader = ctx.loader
  loader.internal = options.modules as never
  const required = new Set(manifest.plugins.map(row => row.id).filter(id => requiredClientEntryNames.has(id)))
  const created = new Map<string, Entry>()
  const ready = Promise.withResolvers<void>()
  let stopped = false
  let readySettled = false

  const rejectReady = (error: unknown): void => {
    if (readySettled) return
    readySettled = true
    ready.reject(error)
  }
  const resolveReady = (): void => {
    if (readySettled || stopped) return
    readySettled = true
    ready.resolve()
  }
  const observe = (entry: Entry): void => {
    const name = entry.options.name
    if (stopped || readySettled || !required.has(name)) return
    created.set(name, entry)
    const fail = (reason: string): void => {
      if (!stopped) rejectReady(new Error(`web boot: 1 required entry did not activate\n${name} (required): ${reason}`))
    }
    if (entry.fiber === undefined) {
      const error = options.modules.importError(name)
      fail(error === undefined ? 'import failed (see console for the import error)' : `import failed: ${error.message}`)
    } else if (entry.fiber.state === FIBER_STATE.FAILED) {
      void activationFailure(entry.fiber).then(fail)
    } else if (created.size === required.size && [...created.values()].every(row => row.fiber?.state === FIBER_STATE.ACTIVE)) {
      resolveReady()
    }
  }
  const stop = (): void => {
    stopped = true
    rejectReady(new DOMException('Client startup was stopped', 'AbortError'))
  }
  ctx.effect(() => stop, 'web boot: readiness')
  options.signal?.addEventListener('abort', stop, { once: true })
  const stopStatus = ctx.on('internal/status', (fiber) => {
    const entry = fiber.entry
    if (entry === undefined || entry.fiber === undefined) return
    onEntryState?.(entry.options.name, STATE_LABELS[entry.fiber.state])
    observe(entry)
  })
  // Readiness may reject before the carrier receives the handle. Releasing its observation owns that rejection.
  void ready.promise.then(stopStatus, stopStatus)

  const rows = manifest.plugins.map(row => row.id)
  for (const name of rows) onEntryState?.(name, 'loading')
  const settled = options.modules.entries.start(loader, prioritizeEntries(manifest, required), {
    created: (entry) => {
      if (entry.fiber === undefined) onEntryState?.(entry.options.name, 'failed')
      observe(entry)
    },
    settled: async () => {
      if (stopped) return
      await assertEntriesActive(ctx, options.modules)
      resolveReady()
    },
  }).catch((error: unknown) => {
    rejectReady(error)
    throw error
  }).finally(() => {
    options.signal?.removeEventListener('abort', stop)
    stopStatus()
  })

  return { ready: ready.promise, settled }
}

/** Prioritize present package dependencies without turning optional metadata edges into activation requirements. */
function prioritizeEntries(manifest: BootManifest, required: ReadonlySet<string>): BootManifest {
  const modules = new Map(manifest.modules.map(row => [row.id, row]))
  const priority = new Set<string>()
  const pending = [...required, ...manifest.plugins.filter(row => row.immediately).map(row => row.id)]
  for (const id of pending) {
    const row = modules.get(id)
    if (row === undefined || priority.has(id)) continue
    priority.add(id)
    for (const dependency of [...row.inject, ...row.external]) {
      pending.push(dependency.endsWith('/client') ? dependency.slice(0, -'/client'.length) : dependency)
    }
  }
  return { ...manifest, plugins: [
    ...manifest.plugins.filter(row => priority.has(row.id)),
    ...manifest.plugins.filter(row => !priority.has(row.id)),
  ] }
}

/**
 * Audit entries that failed import/apply or still wait on missing services.
 * An inactive entry named in the required list rejects startup; other
 * inactive entries produce one warning and leave active siblings running.
 * A failed entry reports its recorded activation error; reading it awaits
 * only failed fibers, which have settled by the time the Loader has.
 * @param ctx - root Context carrying the Loader.
 * @param modules - the module system whose recorded import failures name why an entry
 *   has no fiber; a row with no record points at the console. An entry without a fiber
 *   failed to import or was rejected at creation (its module exports no plugin); like the
 *   Host audit's `failed to import`, both are reported as an import failure.
 * @param warn - sink for the optional-entry warning.
 * @returns resolves after any optional-entry warning.
 * @throws {Error} rejects when a required entry is inactive, listing every non-active entry with its
 *   reason and marking the required ones; no warning is written in that case.
 */
export async function assertEntriesActive(
  ctx: Context,
  modules: Pick<ClientModuleLoader, 'importError'>,
  warn: (message: string) => void = (message) => { console.warn(message) },
): Promise<void> {
  const failures: { name: string; reason: string }[] = []
  for (const entry of ctx.loader.entries()) {
    const name = entry.options.name
    if (entry.fiber === undefined) {
      const importError = modules.importError(name)
      failures.push({
        name,
        reason: importError === undefined
          ? 'import failed (see console for the import error)'
          : `import failed: ${importError.message}`,
      })
      continue
    }
    const state = STATE_LABELS[entry.fiber.state]
    if (state === 'active') continue
    if (state === 'pending') {
      const missing = Object.keys(entry.fiber.inject).filter(service => ctx.get(service) === undefined)
      failures.push({ name, reason: `pending (waiting for service${missing.length === 1 ? '' : 's'}: ${missing.join(', ') || 'unknown'})` })
    } else if (state === 'failed') {
      failures.push({ name, reason: await activationFailure(entry.fiber) })
    } else {
      failures.push({ name, reason: state })
    }
  }
  if (failures.length === 0) return
  const isRequired = (name: string): boolean => requiredClientEntryNames.has(name)
  const required = failures.filter(({ name }) => isRequired(name)).length
  if (required > 0) {
    const lines = failures.map(({ name, reason }) => `${name}${isRequired(name) ? ' (required)' : ''}: ${reason}`)
    throw new Error(`web boot: ${String(required)} required ${entryNoun(required)} did not activate\n${lines.join('\n')}`)
  }
  const lines = failures.map(({ name, reason }) => `${name}: ${reason}`)
  warn(`web boot: warning: ${String(failures.length)} ${entryNoun(failures.length)} did not activate\n${lines.join('\n')}`)
}

/** Singular or plural noun for an entry count in audit reports. */
function entryNoun(count: number): string {
  return count === 1 ? 'entry' : 'entries'
}

/** A failed fiber's recorded activation error; Cordis exposes it only through `await()`, which rethrows it. */
async function activationFailure(fiber: Pick<Fiber, 'await'>): Promise<string> {
  try {
    await fiber.await()
  } catch (error) {
    return `failed: ${String(error)}`
  }
  return 'failed'
}
