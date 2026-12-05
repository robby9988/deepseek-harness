// @vitest-environment jsdom
/** The pre-module curtain stays until application commit and exposes startup failures. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BootPage } from '../../../packages/client/web/src/boot-page.ts'

const html = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8')
const source = /<script>([\s\S]*?)<\/script>/u.exec(html)![1]!

function launch(reducedMotion = false, language = 'en-US'): HTMLElement {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  document.head.innerHTML = parsed.head.innerHTML
  document.body.innerHTML = parsed.body.innerHTML
  runInNewContext(source, {
    document, window, MutationObserver, performance,
    matchMedia: () => ({ matches: reducedMotion }),
    requestAnimationFrame: () => 1, cancelAnimationFrame: vi.fn(),
    setTimeout, clearTimeout, setInterval, clearInterval,
    Intl: {
      NumberFormat: class extends Intl.NumberFormat {
        constructor(locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
          super(locales ?? language, options)
        }
      },
    },
  })
  return document.getElementById('root')!
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(async () => {
  document.getElementById('root')?.replaceChildren(document.createElement('main'))
  await Promise.resolve()
  vi.runOnlyPendingTimers()
  document.head.replaceChildren()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('retains the slow-start scene through BootPage creation and plugin progress until application content commits', async () => {
  const root = launch()
  const page = new BootPage(root)
  page.setTotal(2)
  page.setState('first', 'active')
  await Promise.resolve()
  expect(document.getElementById('dsh-boot-curtain')?.classList.contains('dsh-boot-done')).toBe(false)
  vi.advanceTimersByTime(1600)
  expect(document.getElementById('dsh-boot-curtain')?.classList.contains('dsh-stage-2')).toBe(true)
  root.replaceChildren(document.createElement('main'))
  await Promise.resolve()
  vi.advanceTimersByTime(300)
  expect(document.getElementById('dsh-boot-curtain')).toBeNull()
  expect(document.getElementById('dsh-boot-style')).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it('reveals a required-plugin failure without covering the report or retaining timers', async () => {
  const root = launch()
  const page = new BootPage(root)
  await Promise.resolve()
  vi.advanceTimersByTime(1600)
  page.fail('A required plugin could not start')
  await Promise.resolve()
  vi.advanceTimersByTime(300)
  expect(document.getElementById('dsh-boot-curtain')).toBeNull()
  expect(root.textContent).toContain('A required plugin could not start')
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves the existing boot page visible without an animated curtain for reduced motion', () => {
  const root = launch(true)
  new BootPage(root)
  expect(document.getElementById('dsh-boot-curtain')).toBeNull()
  expect(root.textContent).toContain('Loading plugins')
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['en-US', 'zh-CN', 'zh-CN-u-nu-hanidec'])('keeps the curtain decorative without introducing English copy in %s', async (language) => {
  const root = launch(false, language)
  const page = new BootPage(root)
  const curtain = document.getElementById('dsh-boot-curtain')!
  expect(curtain.getAttribute('aria-hidden')).toBe('true')
  expect(curtain.hasAttribute('aria-label')).toBe(false)
  expect(curtain.querySelector('[aria-label], [title]')).toBeNull()
  expect(curtain.textContent?.trim()).toBe('')
  expect(root.closest('[aria-hidden="true"]')).toBeNull()
  await Promise.resolve()
  vi.advanceTimersByTime(1600)
  const formatted = new Intl.NumberFormat(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(1.6)
  expect(curtain.textContent?.trim()).toBe(`${formatted} s`)
  page.fail('startup failed')
  expect(root.querySelector('[role="alert"]')?.closest('[aria-hidden="true"]')).toBeNull()
})
