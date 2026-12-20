/** Native, read-only Windows smoke; never launches Office or mutates the desktop. */
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { describe, expect, it } from 'vitest'
import { resolveDesktopConfig } from '../src/config.ts'
import { DesktopWorker } from '../src/worker-client.ts'

describe.skipIf(process.platform !== 'win32')('Windows desktop native worker', () => {
  it('discovers Office registrations and reads real process and foreground-window data', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LocalSubprocessRuntime)
      // Include this test process even on busy shared Windows runners.
      const config = resolveDesktopConfig({ maxItems: 10_000, maxResultBytes: 2_097_152 })
      const worker = new DesktopWorker(ctx.subprocess, config)
      try {
        const signal = new AbortController().signal
        const capabilities = await worker.request('capabilities', {}, signal)
        expect(Object.keys(capabilities).sort()).toEqual(['excel', 'outlook', 'word'])
        expect(typeof capabilities.excel).toBe('boolean')
        expect(typeof capabilities.word).toBe('boolean')
        expect(typeof capabilities.outlook).toBe('boolean')

        const processes = await worker.request('system_query', { query: 'processes' }, signal)
        expect(processes.query).toBe('processes')
        expect(processes.truncated).toBe(false)
        if (!Array.isArray(processes.items)) throw new Error('Process query omitted its item array')
        // process.pid is independently known by Node, not taken from the worker response.
        const current = processes.items.find(item => item !== null && typeof item === 'object'
          && !Array.isArray(item) && item.processId === process.pid)
        if (current === undefined || current === null || typeof current !== 'object' || Array.isArray(current)) {
          throw new Error('Process query did not include the known test process')
        }
        expect(typeof current.name).toBe('string')

        const foreground = await worker.request('system_query', { query: 'foreground' }, signal)
        expect(foreground.query).toBe('foreground')
        expect(typeof foreground.truncated).toBe('boolean')
        if (!Array.isArray(foreground.items)) throw new Error('Foreground query omitted its item array')
        // Headless CI can legitimately have no foreground HWND ("0") and an empty title.
        expect(foreground.items).toHaveLength(1)
        const window = foreground.items[0]
        if (window === undefined || window === null || typeof window !== 'object' || Array.isArray(window)) {
          throw new Error('Foreground query did not return window fields')
        }
        expect(window.windowHandle).toMatch(/^-?\d+$/)
        expect(typeof window.processId).toBe('number')
        expect(typeof window.title).toBe('string')
        expect(typeof window.titleTruncated).toBe('boolean')
      } finally {
        await worker.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }
    // Three independently bounded requests plus process teardown need more than
    // the ordinary 30-second test budget when a Windows runner is contended.
  }, 90_000)
})
