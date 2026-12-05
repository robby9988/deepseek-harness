// @vitest-environment jsdom
/** Browser snapshot transitions preserve the live document and settle interrupted theme changes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import { ThemePresenter } from '../src/client/theme-presenter.ts'

const transitionDescriptor = Object.getOwnPropertyDescriptor(document, 'startViewTransition')
const animationDescriptor = Object.getOwnPropertyDescriptor(document.documentElement, 'animate')
const presenters: ThemePresenter[] = []
const completions: Array<() => void> = []

function theme(colorScheme: 'light' | 'dark', tokens: Record<string, string> = {}): ThemeSnapshot {
  const active = { id: colorScheme, colorScheme, tokens }
  return { active, themes: [active], preference: colorScheme, revision: 1,
    fontSizes: { text: 14, code: 11, terminal: 13 }, fontFamilies: { text: '', code: '', terminal: '' } }
}

function presenter(): ThemePresenter {
  const value = new ThemePresenter()
  presenters.push(value)
  value.start()
  value.apply(theme('light'))
  document.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 30 }))
  return value
}

function browserTransitions() {
  const updates: ViewTransitionUpdateCallback[] = []
  const ready = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<undefined>()
  const updateCallbackDone = Promise.withResolvers<undefined>()
  const skipTransition = vi.fn()
  const cancelAnimation = vi.fn()
  const animate = vi.fn(() => ({ cancel: cancelAnimation }))
  const start = vi.fn((update: ViewTransitionUpdateCallback): ViewTransition => {
    updates.push(update)
    return { ready: ready.promise, finished: finished.promise, updateCallbackDone: updateCallbackDone.promise,
      types: new Set<string>(), skipTransition }
  })
  Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
  Object.defineProperty(document.documentElement, 'animate', { configurable: true, value: animate })
  completions.push(() => { ready.resolve(undefined); finished.resolve(undefined); updateCallbackDone.resolve(undefined) })
  return { updates, ready, finished, skipTransition, animate, cancelAnimation, start }
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"><div id="messages"><button id="send">Send</button><input id="draft" value="draft"></div></div>'
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

afterEach(async () => {
  for (const value of presenters.splice(0)) value.dispose()
  for (const complete of completions.splice(0)) complete()
  await Promise.resolve()
  if (transitionDescriptor === undefined) delete (document as Partial<Document>).startViewTransition
  else Object.defineProperty(document, 'startViewTransition', transitionDescriptor)
  if (animationDescriptor === undefined) delete (document.documentElement as Partial<HTMLElement>).animate
  else Object.defineProperty(document.documentElement, 'animate', animationDescriptor)
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('theme transitions', () => {
  it('keeps one live set of controls, focus and scroll while the complete theme changes', async () => {
    const browser = browserTransitions()
    const value = presenter()
    const messages = document.getElementById('messages')!
    const draft = document.getElementById('draft') as HTMLInputElement
    const button = document.getElementById('send')!
    const send = vi.fn()
    button.addEventListener('click', send)
    messages.scrollTop = 400
    draft.focus()
    draft.setSelectionRange(1, 3)
    value.apply(theme('dark', { '--custom-theme-color': 'plum' }))
    expect(document.querySelectorAll('#draft')).toHaveLength(1)
    expect(document.querySelectorAll('#send')).toHaveLength(1)
    await browser.updates[0]!()
    browser.ready.resolve(undefined)
    await browser.ready.promise
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
    expect(document.body.style.getPropertyValue('--custom-theme-color')).toBe('plum')
    expect(document.querySelectorAll('#draft')).toHaveLength(1)
    expect(document.querySelectorAll('#send')).toHaveLength(1)
    expect(document.activeElement).toBe(draft)
    expect(draft.selectionStart).toBe(1)
    expect(draft.selectionEnd).toBe(3)
    expect(messages.scrollTop).toBe(400)
    button.click()
    expect(send).toHaveBeenCalledOnce()
    expect(browser.animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ pseudoElement: '::view-transition-new(root)' }))
    browser.finished.resolve(undefined)
    await browser.finished.promise
    expect(document.head.textContent).not.toContain('::view-transition-new(root)')
  })

  it('applies the latest theme immediately when a change interrupts pending snapshot capture', async () => {
    const browser = browserTransitions()
    const value = presenter()
    value.apply(theme('dark'))
    value.apply(theme('light', { '--latest-token': 'teal' }))
    expect(browser.skipTransition).toHaveBeenCalledOnce()
    expect(document.body.style.getPropertyValue('--latest-token')).toBe('teal')
    await browser.updates[0]!()
    browser.ready.resolve(undefined)
    await browser.ready.promise
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(false)
    expect(document.body.style.getPropertyValue('--latest-token')).toBe('teal')
    expect(browser.animate).not.toHaveBeenCalled()
    expect(browser.start).toHaveBeenCalledOnce()
  })

  it('cancels an active animation on interruption and retracts writes on disposal', async () => {
    const browser = browserTransitions()
    const value = presenter()
    value.apply(theme('dark'))
    await browser.updates[0]!()
    browser.ready.resolve(undefined)
    await browser.ready.promise
    value.apply(theme('light'))
    expect(browser.cancelAnimation).toHaveBeenCalledOnce()
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(false)
    value.dispose()
    expect(document.documentElement.style.colorScheme).toBe('')
    expect(document.head.querySelector('meta[name="theme-color"]')).toBeNull()
  })

  it('prevents a capture callback from restoring theme writes after disposal', async () => {
    const browser = browserTransitions()
    const value = presenter()
    value.apply(theme('dark'))
    value.dispose()
    await browser.updates[0]!()
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(false)
    expect(document.documentElement.style.colorScheme).toBe('')
    expect(document.head.querySelector('meta[name="theme-color"]')).toBeNull()
  })

  it('uses immediate changes when motion is reduced or snapshots are unavailable', () => {
    const browser = browserTransitions()
    const value = presenter()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    value.apply(theme('dark'))
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
    expect(browser.start).not.toHaveBeenCalled()
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    delete (document as Partial<Document>).startViewTransition
    value.apply(theme('light'))
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(false)
  })

  it('keeps the requested theme when the browser cannot capture a view snapshot', async () => {
    const browser = browserTransitions()
    const value = presenter()
    value.apply(theme('dark'))
    browser.ready.reject(new DOMException('Snapshot unavailable', 'InvalidStateError'))
    await expect(browser.ready.promise).rejects.toThrow('Snapshot unavailable')
    await Promise.resolve()
    expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
    expect(browser.skipTransition).toHaveBeenCalledOnce()
    expect(document.head.textContent).not.toContain('::view-transition-new(root)')
  })
})
