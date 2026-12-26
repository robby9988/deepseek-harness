/** Pure vector geometry and Canvas compositing helpers for draft image annotation and cropping. */

/** Available drawing and selection tools in the image annotator. */
export type AnnotateTool = 'pen' | 'rect' | 'arrow' | 'crop'

/** Point in natural image pixel coordinates (or relative canvas space prior to mapping). */
export interface AnnotatePoint {
  readonly x: number
  readonly y: number
}

/** Axis-aligned rectangle in natural image pixel coordinates. */
export interface AnnotateRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Image dimensions used for clamping coordinates. */
export interface AnnotateBounds {
  readonly width: number
  readonly height: number
}

/** Rendered canvas bounds in viewport CSS pixels. */
export interface AnnotateViewportRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** One committed vector annotation stored in natural image coordinates. */
export type AnnotateStroke =
  | {
    readonly kind: 'pen'
    readonly color: string
    readonly width: number
    readonly points: readonly AnnotatePoint[]
  }
  | {
    readonly kind: 'rect'
    readonly color: string
    readonly width: number
    readonly start: AnnotatePoint
    readonly end: AnnotatePoint
  }
  | {
    readonly kind: 'arrow'
    readonly color: string
    readonly width: number
    readonly start: AnnotatePoint
    readonly end: AnnotatePoint
  }

/** Minimal 2D canvas surface required to render committed strokes. */
export interface StrokeDrawContext {
  strokeStyle: string | CanvasGradient | CanvasPattern
  fillStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  lineCap: CanvasLineCap
  lineJoin: CanvasLineJoin
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  closePath(): void
  stroke(): void
  fill(): void
  strokeRect(x: number, y: number, w: number, h: number): void
}

/** Minimal 2D canvas surface required to composite a cropped, annotated export. */
export interface ExportDrawContext extends StrokeDrawContext {
  save(): void
  restore(): void
  translate(x: number, y: number): void
  drawImage(
    image: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void
}

/** Minimal output canvas contract for export compositing. */
export interface ExportCanvas {
  width: number
  height: number
  getContext(contextId: '2d'): ExportDrawContext | null
}

/** Palette offered by the annotator: Mecha Red, Klein Blue, and Amber. */
export const ANNOTATE_COLORS = ['#E62E2D', '#002FA7', '#D97706'] as const

/** Minimum drag dimension (in image pixels) required before a crop selection can be applied. */
export const MIN_CROP_SIZE = 8

/**
 * Clamp one coordinate pair inside `[0, width] x [0, height]`.
 * @param point - source coordinate.
 * @param bounds - inclusive upper bounds.
 * @returns clamped coordinate pair.
 */
export function clampPoint(point: AnnotatePoint, bounds: AnnotateBounds): AnnotatePoint {
  return {
    x: Math.min(Math.max(0, point.x), Math.max(0, bounds.width)),
    y: Math.min(Math.max(0, point.y), Math.max(0, bounds.height)),
  }
}

/**
 * Normalize two corner points into a non-negative axis-aligned rectangle.
 * @param start - drag origin point.
 * @param end - drag terminal point.
 * @returns normalized rectangle with non-negative width and height.
 */
export function normalizeRect(start: AnnotatePoint, end: AnnotatePoint): AnnotateRect {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

/**
 * Clamp an axis-aligned rectangle so it stays strictly within `[0, width] x [0, height]`.
 * @param rect - candidate rectangle.
 * @param bounds - image dimensions.
 * @returns clamped rectangle with non-negative dimensions.
 */
export function clampRect(rect: AnnotateRect, bounds: AnnotateBounds): AnnotateRect {
  const maxWidth = Math.max(0, bounds.width)
  const maxHeight = Math.max(0, bounds.height)
  const x = Math.min(Math.max(0, rect.x), maxWidth)
  const y = Math.min(Math.max(0, rect.y), maxHeight)
  const width = Math.min(Math.max(0, rect.width), maxWidth - x)
  const height = Math.min(Math.max(0, rect.height), maxHeight - y)
  return { x, y, width, height }
}

/**
 * Map a pointer viewport coordinate to a clamped point inside the active image crop region.
 * @param clientX - pointer X coordinate in CSS viewport pixels.
 * @param clientY - pointer Y coordinate in CSS viewport pixels.
 * @param canvasRect - rendered canvas bounding rectangle in CSS viewport pixels.
 * @param crop - active crop region in natural image pixels.
 * @returns natural image coordinate clamped to the active crop.
 */
export function toImagePoint(
  clientX: number,
  clientY: number,
  canvasRect: AnnotateViewportRect,
  crop: AnnotateRect,
): AnnotatePoint {
  if (canvasRect.width <= 0 || canvasRect.height <= 0) {
    return { x: crop.x, y: crop.y }
  }
  const relX = (clientX - canvasRect.left) / canvasRect.width
  const relY = (clientY - canvasRect.top) / canvasRect.height
  const local = clampPoint({ x: relX * crop.width, y: relY * crop.height }, crop)
  return { x: crop.x + local.x, y: crop.y + local.y }
}

/**
 * Compute the two wing points forming a 30-degree triangular arrowhead at `end`.
 * @param start - arrow tail coordinate.
 * @param end - arrow tip coordinate.
 * @param headLength - wing length in pixels.
 * @returns pair of wing points, or null when the arrow has zero length.
 */
export function computeArrowHead(
  start: AnnotatePoint,
  end: AnnotatePoint,
  headLength: number,
): readonly [AnnotatePoint, AnnotatePoint] | null {
  const dx = end.x - start.x
  const dy = end.y - start.y
  if (dx === 0 && dy === 0) return null
  const angle = Math.atan2(dy, dx)
  const spread = Math.PI / 6
  return [
    { x: end.x - headLength * Math.cos(angle - spread), y: end.y - headLength * Math.sin(angle - spread) },
    { x: end.x - headLength * Math.cos(angle + spread), y: end.y - headLength * Math.sin(angle + spread) },
  ]
}

/**
 * Compute a legible base stroke width scaled to the active crop size.
 * @param crop - active crop region in natural image pixels.
 * @returns stroke width in natural image pixels.
 */
export function strokeWidthForCrop(crop: AnnotateRect): number {
  const edge = Math.max(crop.width, crop.height)
  return Math.max(2, Math.round(edge / 220))
}

/**
 * Check whether a candidate crop rectangle is large enough to apply.
 * @param rect - candidate crop rectangle.
 * @param minSize - minimum width and height in pixels.
 * @returns whether both dimensions meet `minSize`.
 */
export function isCropValid(rect: AnnotateRect, minSize = MIN_CROP_SIZE): boolean {
  return rect.width >= minSize && rect.height >= minSize
}

/**
 * Derive a `.png` file name from an original image name.
 * @param originalName - browser file name, possibly empty or without extension.
 * @returns file name ending with `.png`.
 */
export function derivePngFileName(originalName: string): string {
  const trimmed = originalName.trim()
  if (trimmed === '') return 'annotated.png'
  const dot = trimmed.lastIndexOf('.')
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed
  return `${base}.png`
}

/**
 * Draw one vector annotation stroke onto a 2D canvas context.
 * @param ctx - target 2D canvas context.
 * @param stroke - stroke record to render.
 */
export function drawStroke(ctx: StrokeDrawContext, stroke: AnnotateStroke): void {
  ctx.strokeStyle = stroke.color
  ctx.fillStyle = stroke.color
  ctx.lineWidth = stroke.width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  switch (stroke.kind) {
    case 'pen': {
      const first = stroke.points[0]
      if (first === undefined) return
      ctx.beginPath()
      ctx.moveTo(first.x, first.y)
      if (stroke.points.length === 1) {
        ctx.lineTo(first.x, first.y)
        ctx.stroke()
        return
      }
      for (let i = 1; i < stroke.points.length - 1; i += 1) {
        const current = stroke.points[i] as AnnotatePoint
        const next = stroke.points[i + 1] as AnnotatePoint
        const midX = (current.x + next.x) / 2
        const midY = (current.y + next.y) / 2
        ctx.lineTo(midX, midY)
      }
      const last = stroke.points[stroke.points.length - 1] as AnnotatePoint
      ctx.lineTo(last.x, last.y)
      ctx.stroke()
      return
    }
    case 'rect': {
      const rect = normalizeRect(stroke.start, stroke.end)
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height)
      return
    }
    case 'arrow': {
      const wings = computeArrowHead(stroke.start, stroke.end, Math.max(10, stroke.width * 4))
      if (wings === null) return
      ctx.beginPath()
      ctx.moveTo(stroke.start.x, stroke.start.y)
      ctx.lineTo(stroke.end.x, stroke.end.y)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(stroke.end.x, stroke.end.y)
      ctx.lineTo(wings[0].x, wings[0].y)
      ctx.lineTo(wings[1].x, wings[1].y)
      ctx.closePath()
      ctx.fill()
      return
    }
  }
}

/**
 * Composite the cropped source image and all vector strokes at natural pixel resolution.
 * @param source - decoded image source.
 * @param crop - crop region in natural image pixels.
 * @param strokes - ordered vector annotations in natural image coordinates.
 * @param output - target canvas resized to the rounded crop dimensions.
 * @returns true when compositing succeeded, or false when no 2D context is available.
 */
export function compositeAnnotatedImage(
  source: CanvasImageSource,
  crop: AnnotateRect,
  strokes: readonly AnnotateStroke[],
  output: ExportCanvas,
): boolean {
  const width = Math.max(1, Math.round(crop.width))
  const height = Math.max(1, Math.round(crop.height))
  output.width = width
  output.height = height
  const ctx = output.getContext('2d')
  if (ctx === null) return false
  ctx.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height)
  ctx.save()
  ctx.translate(-crop.x, -crop.y)
  for (const stroke of strokes) drawStroke(ctx, stroke)
  ctx.restore()
  return true
}
