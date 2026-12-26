// @vitest-environment jsdom
import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WHALE_ARTWORK, type WhaleArtwork } from '../src/client/home-whale/artwork.ts'
import { attachPixelWhale } from '../src/client/home-whale/renderer.ts'

const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function scene(options: WhaleArtwork = WHALE_ARTWORK, missingContext = false, tokenVars = true) {
  let now = 0
  let nextFrame = 1
  const frames = new Map<number, FrameRequestCallback>()
  const drawing = {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    setTransform: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    globalAlpha: 1,
  }
  const media = Object.assign(new EventTarget(), { matches: false })
  const highContrast = Object.assign(new EventTarget(), { matches: false })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const disposers: ReturnType<typeof vi.fn>[] = []
  let onResize = () => {}
  let onVisibility: (entries: { isIntersecting: boolean }[]) => void = () => {}
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    const partial: Partial<CanvasRenderingContext2D> = drawing
    return missingContext ? null : partial as CanvasRenderingContext2D
  })
  vi.stubGlobal('devicePixelRatio', 3)
  vi.stubGlobal('matchMedia', (query: string) => query.includes('forced-colors') ? highContrast : media)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { onResize = callback; disposers.push(this.disconnect) }
    observe() {}
    disconnect = vi.fn()
  })
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof onVisibility) { onVisibility = callback; disposers.push(this.disconnect) }
    observe() {}
    disconnect = vi.fn()
  })
  const surface = document.createElement('div')
  const canvas = document.createElement('canvas')
  if (tokenVars) {
    canvas.style.setProperty('--dsh-brand-mark-ink', 'rgb(20, 24, 36)')
    canvas.style.setProperty('--dsh-brand-mark-path', 'rgb(0, 47, 167)')
    canvas.style.setProperty('--dsh-brand-mark-spark', 'rgb(230, 46, 45)')
    canvas.style.setProperty('--dsh-brand-mark-rest-opacity', '0.14')
  }
  canvas.style.color = 'rgb(120, 120, 130)'
  let width = 1200
  Object.defineProperties(canvas, {
    clientWidth: { get: () => width },
    clientHeight: { get: () => 900 },
  })
  surface.append(canvas)
  document.body.append(surface)
  const emblem = attachPixelWhale(canvas, options)
  releases.push(emblem.dispose)

  function step(time: number) {
    now = time
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) callback(time)
  }

  return {
    canvas, surface, drawing, media, highContrast, hidden, disposers, frames,
    dispose: emblem.dispose,
    click: emblem.play,
    redraw: emblem.redraw,
    step,
    width: (value: number) => { width = value; onResize() },
    visibility: (entries: { isIntersecting: boolean }[]) => { onVisibility(entries) },
  }
}

describe('official Misi home emblem', () => {
  it('draws the resting Brain-Leaf-Maze watermark at mount and plays an interruptible Klein Blue to Mecha Red pulse', () => {
    const s = scene()
    expect(s.frames.size).toBe(0)
    expect(s.drawing.stroke).toHaveBeenCalled()
    expect(s.drawing.arc).toHaveBeenCalled()
    expect(s.drawing.globalAlpha).toBe(1)

    const restingStrokes = s.drawing.stroke.mock.calls.length
    s.click()
    expect(s.frames.size).toBe(1)

    // Mid-trace phase: Klein Blue pulse draws two layered strokes along the breakthrough vein.
    s.step(900)
    expect(s.drawing.stroke.mock.calls.length).toBeGreaterThan(restingStrokes + 30)
    expect(s.frames.size).toBe(1)

    // Exit spark phase (progress ~0.72): draws both filled dot and expanding Mecha Red ring.
    const arcsBeforeSpark = s.drawing.arc.mock.calls.length
    s.step(1880)
    expect(s.drawing.arc.mock.calls.length).toBeGreaterThanOrEqual(arcsBeforeSpark + 2)

    // Interruptible: a fresh click mid-pulse restarts cleanly from the stem instead of being dropped.
    s.click()
    expect(s.frames.size).toBe(1)
    s.step(2000)
    expect(s.frames.size).toBe(1)

    // Pulse completes after rippleDurationMs from the restart and settles back to resting without looping.
    s.step(4600)
    expect(s.frames.size).toBe(0)
  })

  it('falls back to computed color and default brand hexes when CSS brand variables are absent', () => {
    const s = scene(WHALE_ARTWORK, false, false)
    expect(s.drawing.stroke).toHaveBeenCalled()
    expect(s.drawing.fill).toHaveBeenCalled()
    expect(s.drawing.fillStyle).toBe('#e62e2d')
  })

  it('throttles frames to options.frameRate and coalesces redraw requests', () => {
    const s = scene({ ...WHALE_ARTWORK, frameRate: 20 })
    s.click()
    const afterStart = s.drawing.clearRect.mock.calls.length
    // 10ms < 50ms interval: skips repaint while keeping the loop scheduled.
    s.step(10)
    expect(s.drawing.clearRect).toHaveBeenCalledTimes(afterStart)
    expect(s.frames.size).toBe(1)
    // 60ms >= 50ms interval: paints the next frame.
    s.step(60)
    expect(s.drawing.clearRect.mock.calls.length).toBeGreaterThan(afterStart)

    // Coalesced redraws schedule a single layout frame.
    const framesBefore = s.frames.size
    s.redraw()
    s.redraw()
    expect(s.frames.size).toBe(framesBefore + 1)
    s.step(120)
    expect(s.canvas.width).toBe(2400)
  })

  it('scales down cleanly for narrow viewports and clears when hidden or zero-sized', () => {
    const s = scene()
    s.width(390)
    s.step(20)
    expect(s.canvas.width).toBe(780)

    s.click()
    s.hidden.mockReturnValue(true)
    s.step(100)
    expect(s.frames.size).toBe(0)

    s.hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(s.frames.size).toBe(1)

    s.visibility([])
    expect(s.frames.size).toBe(0)
    s.visibility([{ isIntersecting: true }])
    expect(s.frames.size).toBe(1)

    s.width(0)
    s.step(200)
    expect(s.frames.size).toBe(0)
  })

  it('keeps only the static resting watermark when reduced motion is enabled', () => {
    const s = scene()
    s.click()
    expect(s.frames.size).toBe(1)

    // Media change mid-pulse stops the loop and repaints resting state.
    s.media.matches = true
    s.media.dispatchEvent(new Event('change'))
    expect(s.frames.size).toBe(0)

    // Click under reduced motion does not schedule any frame.
    s.click()
    expect(s.frames.size).toBe(0)

    // Enabling reduced motion before a scheduled tick stops inside tick().
    s.media.matches = false
    s.click()
    expect(s.frames.size).toBe(1)
    s.media.matches = true
    s.step(500)
    expect(s.frames.size).toBe(0)
  })

  it('uses system foreground color without pulsing under forced-colors', () => {
    const s = scene()
    expect(s.drawing.stroke).toHaveBeenCalled()
    s.click()
    expect(s.frames.size).toBe(1)

    s.highContrast.matches = true
    s.highContrast.dispatchEvent(new Event('change'))
    expect(s.frames.size).toBe(0)
    expect(s.drawing.fillStyle).toBe('rgb(120, 120, 130)')
    s.click()
    expect(s.frames.size).toBe(0)
  })

  it('cancels frames and ignores callbacks after disposal', () => {
    const s = scene()
    s.click()
    s.redraw()
    s.dispose()
    expect(s.frames.size).toBe(0)
    s.redraw()
    s.visibility([{ isIntersecting: true }])
    s.click()
    expect(s.frames.size).toBe(0)
    for (const disconnect of s.disposers) expect(disconnect).toHaveBeenCalledOnce()
  })

  it('returns an inert handle when Canvas 2D is unavailable', () => {
    const s = scene(WHALE_ARTWORK, true)
    s.click()
    s.redraw()
    s.dispose()
    expect(s.frames.size).toBe(0)
    expect(s.disposers).toHaveLength(0)
  })
})
