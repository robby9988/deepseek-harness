import { describe, expect, it, vi } from 'vitest'
import {
  ANNOTATE_COLORS,
  clampPoint,
  clampRect,
  compositeAnnotatedImage,
  computeArrowHead,
  derivePngFileName,
  drawStroke,
  isCropValid,
  normalizeRect,
  strokeWidthForCrop,
  toImagePoint,
} from '../src/annotate-geometry.ts'
import type { ExportDrawContext, StrokeDrawContext } from '../src/annotate-geometry.ts'

function makeDrawContext(): ExportDrawContext {
  return {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    strokeRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    drawImage: vi.fn(),
  }
}

describe('annotate-geometry', () => {
  it('clamps points and rectangles within image bounds', () => {
    expect(ANNOTATE_COLORS).toEqual(['#E62E2D', '#002FA7', '#D97706'])
    expect(clampPoint({ x: -10, y: 250 }, { width: 100, height: 200 })).toEqual({ x: 0, y: 200 })
    expect(clampPoint({ x: 20, y: 30 }, { width: -5, height: -5 })).toEqual({ x: 0, y: 0 })
    expect(normalizeRect({ x: 50, y: 80 }, { x: 10, y: 20 })).toEqual({ x: 10, y: 20, width: 40, height: 60 })
    expect(clampRect({ x: 80, y: -10, width: 50, height: 300 }, { width: 100, height: 200 }))
      .toEqual({ x: 80, y: 0, width: 20, height: 200 })
  })

  it('maps pointer coordinates onto the active crop region', () => {
    const crop = { x: 50, y: 100, width: 200, height: 100 }
    expect(toImagePoint(150, 70, { left: 50, top: 20, width: 100, height: 100 }, crop))
      .toEqual({ x: 250, y: 150 })
    expect(toImagePoint(999, -20, { left: 0, top: 0, width: 100, height: 100 }, crop))
      .toEqual({ x: 250, y: 100 })
    expect(toImagePoint(10, 10, { left: 0, top: 0, width: 0, height: 100 }, crop))
      .toEqual({ x: 50, y: 100 })
    expect(toImagePoint(10, 10, { left: 0, top: 0, width: 100, height: 0 }, crop))
      .toEqual({ x: 50, y: 100 })
  })

  it('computes arrowhead wings, stroke width, crop validity, and PNG filenames', () => {
    expect(computeArrowHead({ x: 10, y: 10 }, { x: 10, y: 10 }, 12)).toBeNull()
    const wings = computeArrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 10)
    expect(wings).not.toBeNull()
    expect(wings?.[0].x).toBeCloseTo(100 - 10 * Math.cos(Math.PI / 6))
    expect(wings?.[1].x).toBeCloseTo(100 - 10 * Math.cos(Math.PI / 6))

    expect(strokeWidthForCrop({ x: 0, y: 0, width: 100, height: 100 })).toBe(2)
    expect(strokeWidthForCrop({ x: 0, y: 0, width: 1100, height: 400 })).toBe(5)
    expect(isCropValid({ x: 0, y: 0, width: 8, height: 8 })).toBe(true)
    expect(isCropValid({ x: 0, y: 0, width: 7, height: 20 })).toBe(false)
    expect(isCropValid({ x: 0, y: 0, width: 20, height: 7 })).toBe(false)

    expect(derivePngFileName('')).toBe('annotated.png')
    expect(derivePngFileName('   ')).toBe('annotated.png')
    expect(derivePngFileName('photo.jpg')).toBe('photo.png')
    expect(derivePngFileName('capture')).toBe('capture.png')
    expect(derivePngFileName('.hidden')).toBe('.hidden.png')
  })

  it('draws pen, rectangle, and arrow strokes and handles degenerate shapes', () => {
    const ctx = makeDrawContext() as StrokeDrawContext

    drawStroke(ctx, { kind: 'pen', color: '#E62E2D', width: 3, points: [] })
    expect(ctx.stroke).not.toHaveBeenCalled()

    drawStroke(ctx, { kind: 'pen', color: '#E62E2D', width: 3, points: [{ x: 10, y: 20 }] })
    expect(ctx.moveTo).toHaveBeenCalledWith(10, 20)
    expect(ctx.lineTo).toHaveBeenCalledWith(10, 20)
    expect(ctx.stroke).toHaveBeenCalledTimes(1)

    drawStroke(ctx, {
      kind: 'pen',
      color: '#002FA7',
      width: 4,
      points: [{ x: 0, y: 0 }, { x: 10, y: 20 }, { x: 30, y: 40 }],
    })
    expect(ctx.lineTo).toHaveBeenCalledWith(20, 30)
    expect(ctx.lineTo).toHaveBeenCalledWith(30, 40)
    expect(ctx.stroke).toHaveBeenCalledTimes(2)

    drawStroke(ctx, {
      kind: 'rect',
      color: '#D97706',
      width: 2,
      start: { x: 40, y: 50 },
      end: { x: 10, y: 20 },
    })
    expect(ctx.strokeRect).toHaveBeenCalledWith(10, 20, 30, 30)

    drawStroke(ctx, {
      kind: 'arrow',
      color: '#E62E2D',
      width: 3,
      start: { x: 5, y: 5 },
      end: { x: 5, y: 5 },
    })
    expect(ctx.fill).not.toHaveBeenCalled()

    drawStroke(ctx, {
      kind: 'arrow',
      color: '#E62E2D',
      width: 3,
      start: { x: 0, y: 0 },
      end: { x: 100, y: 0 },
    })
    expect(ctx.closePath).toHaveBeenCalledOnce()
    expect(ctx.fill).toHaveBeenCalledOnce()
  })

  it('composites cropped source and translated strokes onto an export canvas', () => {
    const nullCanvas = { width: 0, height: 0, getContext: () => null }
    expect(compositeAnnotatedImage({} as CanvasImageSource, { x: 0, y: 0, width: 10, height: 10 }, [], nullCanvas))
      .toBe(false)

    const ctx = makeDrawContext()
    const canvas = { width: 0, height: 0, getContext: () => ctx }
    const source = {} as CanvasImageSource
    const ok = compositeAnnotatedImage(
      source,
      { x: 10, y: 20, width: 100.4, height: 50.6 },
      [{ kind: 'rect', color: '#E62E2D', width: 2, start: { x: 15, y: 25 }, end: { x: 45, y: 55 } }],
      canvas,
    )
    expect(ok).toBe(true)
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(51)
    expect(ctx.drawImage).toHaveBeenCalledWith(source, 10, 20, 100.4, 50.6, 0, 0, 100, 51)
    expect(ctx.save).toHaveBeenCalledOnce()
    expect(ctx.translate).toHaveBeenCalledWith(-10, -20)
    expect(ctx.strokeRect).toHaveBeenCalledWith(15, 25, 30, 30)
    expect(ctx.restore).toHaveBeenCalledOnce()
  })
})
