/** Procedural Canvas 2D Misi Brain-Leaf-Maze home emblem with interruptible Klein Blue to Mecha Red pulse. */
import {
  MISI_LOGO_BLUE_PATH,
  MISI_LOGO_INK_PATHS,
  MISI_LOGO_RED_DOT,
  MISI_LOGO_VIEWBOX,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WhaleArtwork } from './artwork.ts'

/** Control of one attached home emblem decoration. */
export interface PixelWhaleHandle {
  /** Start or smoothly restart one breakthrough pulse; ignored when hidden or under reduced motion. */
  play: () => void
  /**
   * Repaint at the next frame with the canvas's current theme tokens, coalescing calls and ignored after disposal.
   * The owner calls it when the theme palette changes; size changes are observed here.
   */
  redraw: () => void
  /** Release frame work and observers; late callbacks are ignored. */
  dispose: () => void
}

interface Point {
  readonly x: number
  readonly y: number
  readonly distance: number
}

interface Palette {
  readonly ink: string
  readonly path: string
  readonly spark: string
  readonly restingOpacity: number
}

type PathCommand =
  | { readonly type: 'M'; readonly x: number; readonly y: number }
  | { readonly type: 'L'; readonly x: number; readonly y: number }
  | { readonly type: 'Q'; readonly cx: number; readonly cy: number; readonly x: number; readonly y: number }
  | { readonly type: 'C'; readonly c1x: number; readonly c1y: number; readonly c2x: number; readonly c2y: number; readonly x: number; readonly y: number }

const NO_WHALE: PixelWhaleHandle = { play: () => {}, redraw: () => {}, dispose: () => {} }
const CURVE_STEPS = 16
const FALLBACK_PATH_COLOR = '#002fa7'
const FALLBACK_SPARK_COLOR = '#e62e2d'

/** Parse the absolute M/L/Q/C commands used by the Misi emblem paths. */
function parsePath(d: string): readonly PathCommand[] {
  const tokens = d.trim().split(/\s+/u)
  const commands: PathCommand[] = []
  let index = 0
  while (index < tokens.length) {
    const op = tokens[index++]
    if (op === 'M' || op === 'L') {
      commands.push({ type: op, x: Number(tokens[index++]), y: Number(tokens[index++]) })
    } else if (op === 'Q') {
      commands.push({
        type: 'Q',
        cx: Number(tokens[index++]),
        cy: Number(tokens[index++]),
        x: Number(tokens[index++]),
        y: Number(tokens[index++]),
      })
    } else {
      commands.push({
        type: 'C',
        c1x: Number(tokens[index++]),
        c1y: Number(tokens[index++]),
        c2x: Number(tokens[index++]),
        c2y: Number(tokens[index++]),
        x: Number(tokens[index++]),
        y: Number(tokens[index++]),
      })
    }
  }
  return commands
}

const INK_COMMANDS = MISI_LOGO_INK_PATHS.map(parsePath)
const BLUE_COMMANDS = parsePath(MISI_LOGO_BLUE_PATH)

interface PathSegment {
  readonly a: Point
  readonly b: Point
}

/** Sample one parsed path into cumulative-distance segments for progressive stroke tracing. */
function samplePath(commands: readonly PathCommand[]): { readonly segments: readonly PathSegment[]; readonly totalLength: number } {
  const segments: PathSegment[] = []
  let prev: Point | undefined
  let x = 0
  let y = 0
  let distance = 0
  const push = (nx: number, ny: number): void => {
    if (prev !== undefined) {
      distance += Math.hypot(nx - x, ny - y)
      const next: Point = { x: nx, y: ny, distance }
      segments.push({ a: prev, b: next })
      prev = next
    } else {
      prev = { x: nx, y: ny, distance: 0 }
    }
    x = nx
    y = ny
  }
  for (const command of commands) {
    if (command.type === 'M') {
      push(command.x, command.y)
    } else if (command.type === 'L') {
      push(command.x, command.y)
    } else if (command.type === 'Q') {
      const sx = x
      const sy = y
      for (let step = 1; step <= CURVE_STEPS; step++) {
        const t = step / CURVE_STEPS
        const mt = 1 - t
        push(
          mt * mt * sx + 2 * mt * t * command.cx + t * t * command.x,
          mt * mt * sy + 2 * mt * t * command.cy + t * t * command.y,
        )
      }
    } else {
      const sx = x
      const sy = y
      for (let step = 1; step <= CURVE_STEPS; step++) {
        const t = step / CURVE_STEPS
        const mt = 1 - t
        push(
          mt * mt * mt * sx + 3 * mt * mt * t * command.c1x + 3 * mt * t * t * command.c2x + t * t * t * command.x,
          mt * mt * mt * sy + 3 * mt * mt * t * command.c1y + 3 * mt * t * t * command.c2y + t * t * t * command.y,
        )
      }
    }
  }
  return { segments, totalLength: distance }
}

const BLUE_TRACE = samplePath(BLUE_COMMANDS)

/** Trace a pre-parsed path onto the 2D context. */
function traceCommands(ctx: CanvasRenderingContext2D, commands: readonly PathCommand[]): void {
  ctx.beginPath()
  for (const command of commands) {
    if (command.type === 'M') ctx.moveTo(command.x, command.y)
    else if (command.type === 'L') ctx.lineTo(command.x, command.y)
    else if (command.type === 'Q') ctx.quadraticCurveTo(command.cx, command.cy, command.x, command.y)
    else ctx.bezierCurveTo(command.c1x, command.c1y, command.c2x, command.c2y, command.x, command.y)
  }
  ctx.stroke()
}

/** Stroke the slice `[startFrac, endFrac]` of the sampled breakthrough path (requires `0 <= startFrac < endFrac <= 1`). */
function strokeSampleSlice(ctx: CanvasRenderingContext2D, startFrac: number, endFrac: number): void {
  const startDist = startFrac * BLUE_TRACE.totalLength
  const endDist = endFrac * BLUE_TRACE.totalLength
  ctx.beginPath()
  let started = false
  for (const { a, b } of BLUE_TRACE.segments) {
    if (b.distance < startDist) continue
    if (a.distance > endDist) break
    const span = b.distance - a.distance
    const t0 = Math.max(0, (startDist - a.distance) / span)
    const t1 = Math.min(1, (endDist - a.distance) / span)
    const x0 = a.x + (b.x - a.x) * t0
    const y0 = a.y + (b.y - a.y) * t0
    const x1 = a.x + (b.x - a.x) * t1
    const y1 = a.y + (b.y - a.y) * t1
    if (!started) {
      ctx.moveTo(x0, y0)
      started = true
    }
    ctx.lineTo(x1, y1)
  }
  ctx.stroke()
}

/** Read current dual-theme Misi palette tokens, or system foreground under forced colors. */
function readPalette(canvas: HTMLCanvasElement, forcedColors: boolean, fallbackRestingOpacity: number): Palette {
  const style = getComputedStyle(canvas)
  const parsedRest = Number.parseFloat(style.getPropertyValue('--dsh-brand-mark-rest-opacity').trim())
  const restingOpacity = Number.isFinite(parsedRest) ? parsedRest : fallbackRestingOpacity
  if (forcedColors) {
    return { ink: style.color, path: style.color, spark: style.color, restingOpacity }
  }
  const ink = style.getPropertyValue('--dsh-brand-mark-ink').trim()
  const path = style.getPropertyValue('--dsh-brand-mark-path').trim()
  const spark = style.getPropertyValue('--dsh-brand-mark-spark').trim()
  return {
    ink: ink !== '' ? ink : style.color,
    path: path !== '' ? path : FALLBACK_PATH_COLOR,
    spark: spark !== '' ? spark : FALLBACK_SPARK_COLOR,
    restingOpacity,
  }
}

/** Smooth cubic ease-out for calm, physical deceleration. */
function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return 1 - (1 - clamped) ** 3
}

/**
 * Bind one noninteractive Misi Brain-Leaf-Maze home decoration.
 * Missing Canvas support returns a no-op handle, so home stays usable without decoration.
 * @param canvas - presentation-owned output, reading dual-theme brand tokens from CSS.
 * @param options - fixed opacity, frame rate, and pulse duration artwork.
 * @returns the interruptible playback trigger, theme repaint hook, and teardown.
 */
export function attachPixelWhale(canvas: HTMLCanvasElement, options: WhaleArtwork): PixelWhaleHandle {
  const context = canvas.getContext('2d')
  if (context === null) return NO_WHALE
  const ctx = context
  const media = matchMedia('(prefers-reduced-motion: reduce)')
  const highContrast = matchMedia('(forced-colors: active)')
  let palette = readPalette(canvas, highContrast.matches, options.restingOpacity)
  let started: number | undefined
  let disposed = false
  let visible = true
  let frame = 0
  let layoutFrame = 0
  let last = -Infinity
  let width = 0
  let height = 0
  let scale = 0
  let originX = 0
  let originY = 0

  const moving = () => !media.matches && !highContrast.matches
  const drawable = () => !disposed && !document.hidden && visible && width > 0 && height > 0

  function clear(): void {
    ctx.clearRect(0, 0, width, height)
  }

  function stopPulse(): void {
    cancelAnimationFrame(frame)
    frame = 0
    started = undefined
  }

  function paint(now: number): void {
    clear()
    let progress: number | undefined
    if (started !== undefined) {
      const elapsed = (now - started) / options.rippleDurationMs
      if (elapsed >= 1) started = undefined
      else progress = Math.max(0, elapsed)
    }

    const lift = progress === undefined
      ? 0
      : Math.sin(Math.min(1, progress) * Math.PI)

    ctx.save()
    ctx.translate(originX, originY)
    ctx.scale(scale, scale)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    // 1. Resting architectural Brain-Leaf-Maze contour and veins.
    ctx.strokeStyle = palette.ink
    ctx.lineWidth = 2.35
    ctx.globalAlpha = palette.restingOpacity + lift * 0.08
    for (const commands of INK_COMMANDS) traceCommands(ctx, commands)

    // 2. Resting Klein Blue labyrinth pathway.
    ctx.strokeStyle = palette.path
    ctx.lineWidth = 2.45
    ctx.globalAlpha = options.restingOpacity * 1.45 + lift * 0.14
    traceCommands(ctx, BLUE_COMMANDS)

    // 3. Interruptible Klein Blue breakthrough pulse from stem to maze exit.
    if (progress !== undefined) {
      const head = easeOutCubic(progress / 0.68)
      const tail = easeOutCubic((progress - 0.24) / 0.66)
      const pulseEnvelope = Math.min(1, progress * 10, (1 - progress) * 4.5)
      if (head > tail && pulseEnvelope > 0.01) {
        ctx.strokeStyle = palette.path
        ctx.lineWidth = 5.4
        ctx.globalAlpha = options.activeOpacity * 0.24 * pulseEnvelope
        strokeSampleSlice(ctx, tail, head)

        ctx.lineWidth = 2.85
        ctx.globalAlpha = options.activeOpacity * pulseEnvelope
        strokeSampleSlice(ctx, tail, head)
      }
    }

    // 4. Terminal Mecha Red exit dot and expanding completion ring.
    const sparkPhase = progress === undefined ? 0 : Math.max(0, Math.min(1, (progress - 0.56) / 0.36))
    const sparkBloom = Math.sin(sparkPhase * Math.PI)
    ctx.fillStyle = palette.spark
    ctx.globalAlpha = Math.min(1, options.restingOpacity * 2.2 + sparkBloom * options.activeOpacity)
    ctx.beginPath()
    ctx.arc(MISI_LOGO_RED_DOT.cx, MISI_LOGO_RED_DOT.cy, MISI_LOGO_RED_DOT.r + sparkBloom * 1.1, 0, Math.PI * 2)
    ctx.fill()

    if (sparkPhase > 0 && sparkPhase < 1) {
      const ringRadius = MISI_LOGO_RED_DOT.r + easeOutCubic(sparkPhase) * 9.5
      ctx.strokeStyle = palette.spark
      ctx.lineWidth = 1.4
      ctx.globalAlpha = (1 - sparkPhase) * options.activeOpacity * 0.85
      ctx.beginPath()
      ctx.arc(MISI_LOGO_RED_DOT.cx, MISI_LOGO_RED_DOT.cy, ringRadius, 0, Math.PI * 2)
      ctx.stroke()
    }

    ctx.restore()
    ctx.globalAlpha = 1
  }

  function tick(now: number): void {
    frame = 0
    if (!drawable()) return
    if (!moving()) {
      stopPulse()
      paint(now)
      return
    }
    if (now - last + 0.5 >= 1000 / options.frameRate) {
      paint(now)
      last = now
    }
    if (started !== undefined) frame = requestAnimationFrame(tick)
  }

  function resume(): void {
    cancelAnimationFrame(frame)
    frame = 0
    if (disposed) return
    palette = readPalette(canvas, highContrast.matches, options.restingOpacity)
    if (!moving()) stopPulse()
    if (!drawable()) {
      clear()
      return
    }
    const now = performance.now()
    paint(now)
    last = now
    if (started !== undefined) frame = requestAnimationFrame(tick)
  }

  function resize(): void {
    width = canvas.clientWidth
    height = canvas.clientHeight
    const dpr = Math.min(devicePixelRatio, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const emblemSize = Math.min(width * 0.92, Math.max(width * 0.48, 320), height * 0.72, 560)
    scale = emblemSize / MISI_LOGO_VIEWBOX.width
    originX = (width - emblemSize) / 2
    originY = height * 0.45 - emblemSize / 2
    resume()
  }

  function scheduleResize(): void {
    if (disposed || layoutFrame !== 0) return
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0
      resize()
    })
  }

  function play(): void {
    if (!moving() || !drawable()) return
    // Interruptible: each fresh blank-space click restarts the breakthrough wave cleanly from the stem.
    started = performance.now()
    resume()
  }

  const sizeObserver = new ResizeObserver(scheduleResize)
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false
    resume()
  })
  sizeObserver.observe(canvas)
  visibilityObserver.observe(canvas)
  document.addEventListener('visibilitychange', resume)
  media.addEventListener('change', resume)
  highContrast.addEventListener('change', resume)
  resize()
  const dispose = (): void => {
    disposed = true
    stopPulse()
    clear()
    cancelAnimationFrame(layoutFrame)
    layoutFrame = 0
    sizeObserver.disconnect()
    visibilityObserver.disconnect()
    document.removeEventListener('visibilitychange', resume)
    media.removeEventListener('change', resume)
    highContrast.removeEventListener('change', resume)
  }
  return { play, redraw: scheduleResize, dispose }
}
