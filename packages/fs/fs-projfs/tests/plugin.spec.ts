/** Real Cordis ownership with only native mount startup/stop substituted. */
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as Projfs from '../src/index.ts'
import type { ProjectionCallbacks } from '../src/projection.ts'
import { PROJFS_RESULT } from '../src/projection.ts'

const native = vi.hoisted(() => ({
  loaded: 0, stopped: 0, deferred: false,
  callbacks: undefined as ProjectionCallbacks | undefined,
  resume: undefined as (() => void) | undefined,
}))
vi.mock('../src/native.ts', () => ({
  async loadProjfsNative() {
    native.loaded++
    return { names: { compare: (a: string, b: string) => a.localeCompare(b), matches: () => true },
      async start(_root: string, callbacks: ProjectionCallbacks) {
        native.callbacks = callbacks
        if (native.deferred) await new Promise<void>((resolve) => { native.resume = resolve })
        return { async dispose() { native.stopped++; callbacks.close() } }
      } }
  },
}))
const contexts: Context[] = []
beforeEach(() => {
  native.loaded = 0; native.stopped = 0; native.deferred = false; native.callbacks = undefined; native.resume = undefined
})
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  return ctx
}

it('uses actual plugin config and retires mounted-path guidance with native ownership', async () => {
  const ctx = await setup()
  await ctx.plugin(Projfs, {})
  expect(native.loaded).toBe(0)
  const fiber = await ctx.plugin(Projfs, { enabled: true, mountRoot: 'C:\\docs\\snapshot', resources: [{ path: 'guide.txt', content: 'guide' }] })
  expect(native.callbacks?.query('guide.txt')).toBe(PROJFS_RESULT.ok)
  expect((await ctx.systemPrompt.assemble()).sections.find(section => section.name.startsWith('projfs:'))?.text).toContain('C:\\\\docs\\\\snapshot')
  await fiber.dispose()
  expect(native.stopped).toBe(1)
  expect(native.callbacks?.query('guide.txt')).toBe(PROJFS_RESULT.denied)
  expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name.startsWith('projfs:'))).toBe(false)
})

it('stops a late native mount when its owning plugin unloads during startup', async () => {
  const ctx = await setup()
  native.deferred = true
  const fiber = ctx.plugin(Projfs, { enabled: true, mountRoot: 'C:\\docs\\late', resources: [{ path: 'guide.txt', content: 'guide' }] })
  // Startup crosses a dynamic native import; wait until that observed boundary is reached.
  for (let turn = 0; turn < 20 && native.resume === undefined; turn++) await setImmediate()
  if (native.resume === undefined) throw new Error('Native mount did not reach its controlled startup boundary')
  const stopping = fiber.dispose()
  native.resume()
  await stopping
  expect(native.stopped).toBe(1)
  expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name.startsWith('projfs:'))).toBe(false)
})
