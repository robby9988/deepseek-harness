// @vitest-environment jsdom
import { useRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOCUS_FLOW_TIMING, Input, prefersReducedMotion, useFocusFlowBorder } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Container with two controls, so focus can move inside it and back out. */
function Flow({ enabled }: { enabled: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null)
  useFocusFlowBorder(ref, enabled)
  return (
    <div ref={ref} data-testid="host">
      <input aria-label="first" />
      <input aria-label="second" />
    </div>
  )
}

/** Container whose control already holds focus when the effect mounts. */
function AutoFocusFlow() {
  const ref = useRef<HTMLDivElement | null>(null)
  useFocusFlowBorder(ref)
  return (
    <div ref={ref} data-testid="host">
      <input aria-label="first" autoFocus />
    </div>
  )
}

/** A ref that never attaches to an element. */
function DetachedFlow() {
  const ref = useRef<HTMLDivElement | null>(null)
  useFocusFlowBorder(ref)
  return <output data-testid="detached">no host</output>
}

/** jsdom's PointerEvent support varies, so dispatch a mouse event carrying the pointer fields. */
function pointerMove(target: Element, clientX: number, clientY: number, pointerType = 'mouse'): void {
  const event = Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX, clientY }), { pointerType })
  target.dispatchEvent(event)
}

/** Pointer clock, stepped by hand so the idle decay timers never fire mid-burst. */
let clock = 0

beforeEach(() => {
  clock = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('prefersReducedMotion', () => {
  it('reads the reduce preference and tolerates a missing query API', () => {
    expect(prefersReducedMotion()).toBe(false)
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    expect(prefersReducedMotion()).toBe(true)
    vi.stubGlobal('matchMedia', undefined)
    expect(prefersReducedMotion()).toBe(false)
  })
})

describe('useFocusFlowBorder', () => {
  it('leaves an unfocused container unmarked', () => {
    const { unmount } = render(<Flow enabled />)
    const host = screen.getByTestId('host')
    expect(host.getAttribute('data-focus-within')).toBeNull()
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    unmount()
  })

  it('marks a container that already holds focus at mount without igniting', () => {
    render(<AutoFocusFlow />)
    const host = screen.getByTestId('host')
    expect(host.getAttribute('data-focus-within')).toBe('true')
    expect(host.getAttribute('data-focus-flow')).toBeNull()
  })

  it('leaves the container unmarked when the document has no focused element at mount', () => {
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => null })
    try {
      render(<Flow enabled />)
      expect(screen.getByTestId('host').getAttribute('data-focus-within')).toBeNull()
    } finally {
      Reflect.deleteProperty(document, 'activeElement')
    }
  })

  it('ignores a ref that never attaches to an element', () => {
    expect(() => render(<DetachedFlow />)).not.toThrow()
    expect(screen.getByTestId('detached').getAttribute('data-focus-within')).toBeNull()
  })

  it('ignites on entering focus, ignores a repeat, and decays after the focus hold', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-within')).toBe('true')
    expect(host.getAttribute('data-focus-flow')).toBe('active')
    vi.advanceTimersByTime(FOCUS_FLOW_TIMING.focusHoldMs)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    expect(host.getAttribute('data-focus-within')).toBe('true')
  })

  it('keeps the marks while focus moves between controls inside the container', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    fireEvent.focusOut(host, { relatedTarget: screen.getByLabelText('second') })
    expect(host.getAttribute('data-focus-within')).toBe('true')
    expect(host.getAttribute('data-focus-flow')).toBe('active')
  })

  it('clears the marks when focus leaves the container', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    const outside = document.createElement('button')
    document.body.append(outside)
    fireEvent.focusIn(host)
    fireEvent.focusOut(host, { relatedTarget: outside })
    expect(host.getAttribute('data-focus-within')).toBeNull()
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    outside.remove()
  })

  it('cancels a pending origin frame when focus leaves', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    pointerMove(host, 100, 0)
    fireEvent.focusOut(host, { relatedTarget: null })
    vi.advanceTimersByTime(16)
    expect(host.style.getPropertyValue('--dsh-flow-origin')).toBe('')
    expect(host.getAttribute('data-focus-within')).toBeNull()
  })

  it('clears marks on a container that never ignited', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusOut(host, { relatedTarget: null })
    expect(host.getAttribute('data-focus-within')).toBeNull()
    expect(host.getAttribute('data-focus-flow')).toBeNull()
  })

  it('ignites on typing while focused and ignores input while focus is outside', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.keyDown(host)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.focusIn(host)
    vi.advanceTimersByTime(FOCUS_FLOW_TIMING.focusHoldMs)
    fireEvent.keyDown(host)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
    vi.advanceTimersByTime(FOCUS_FLOW_TIMING.keyHoldMs)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.input(host)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
  })

  it('ignores touch pointers and micro-jitter, then writes the latest origin once per frame', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    pointerMove(host, 100, 0)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.focusIn(host)
    vi.advanceTimersByTime(FOCUS_FLOW_TIMING.focusHoldMs)
    pointerMove(host, 100, 0, 'touch')
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    pointerMove(host, 100, 0)
    pointerMove(host, 102, 2)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
    pointerMove(host, 0, 100)
    vi.advanceTimersByTime(16)
    expect(host.style.getPropertyValue('--dsh-flow-origin')).toBe('180deg')
    vi.advanceTimersByTime(FOCUS_FLOW_TIMING.pointerHoldMs)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
  })

  it('caps a pointer-only sweep, rests, and resumes immediately on typing', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    for (let step = 1; step <= 23; step += 1) {
      clock += 100
      pointerMove(host, step * 20, 0)
    }
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    clock += 100
    pointerMove(host, 600, 0)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.keyDown(host)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
    clock += 100
    pointerMove(host, 620, 0)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
  })

  it('resumes pointer motion after the cooldown expires', () => {
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    for (let step = 1; step <= 23; step += 1) {
      clock += 100
      pointerMove(host, step * 20, 0)
    }
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    clock = 2300 + FOCUS_FLOW_TIMING.pointerCooldownMs
    pointerMove(host, 700, 0)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
  })

  it('keeps the static mark and never ignites under reduced motion', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-within')).toBe('true')
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.keyDown(host)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    pointerMove(host, 100, 0)
    vi.advanceTimersByTime(16)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    expect(host.style.getPropertyValue('--dsh-flow-origin')).toBe('')
  })

  it('clears marks, inline style and pending work on unmount', () => {
    const { unmount } = render(<Flow enabled />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    pointerMove(host, 100, 0)
    vi.advanceTimersByTime(16)
    expect(host.style.getPropertyValue('--dsh-flow-origin')).toBe('90deg')
    unmount()
    expect(host.getAttribute('data-focus-within')).toBeNull()
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    expect(host.style.getPropertyValue('--dsh-flow-origin')).toBe('')
    vi.advanceTimersByTime(5000)
    expect(host.getAttribute('data-focus-flow')).toBeNull()
  })

  it('stays inert when disabled and clears a previous run when it turns off', () => {
    const { rerender } = render(<Flow enabled={false} />)
    const host = screen.getByTestId('host')
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-within')).toBeNull()
    rerender(<Flow enabled />)
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-flow')).toBe('active')
    rerender(<Flow enabled={false} />)
    expect(host.getAttribute('data-focus-within')).toBeNull()
    expect(host.getAttribute('data-focus-flow')).toBeNull()
    fireEvent.focusIn(host)
    expect(host.getAttribute('data-focus-within')).toBeNull()
  })
})

describe('Input focus-flow wrap', () => {
  it('marks the wrapper while the native input has focus', () => {
    render(<Input aria-label="Search" />)
    const wrap = screen.getByRole('textbox', { name: 'Search' }).parentElement as HTMLElement
    fireEvent.focusIn(wrap)
    expect(wrap.getAttribute('data-focus-flow')).toBe('active')
  })

  it('stays inert while the input is disabled', () => {
    render(<Input aria-label="Search" disabled />)
    const wrap = screen.getByRole('textbox', { name: 'Search' }).parentElement as HTMLElement
    fireEvent.focusIn(wrap)
    expect(wrap.getAttribute('data-focus-within')).toBeNull()
  })
})
