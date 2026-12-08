/**
 * Interruptible, frame-rate-independent single-ring radial optical wavefront
 * overlay for light (Oxford Monograph) <-> dark (Machined Chassis) theme
 * switches. Reads live accent colors from `ui-theme` CSS custom properties
 * rather than hardcoding palette literals.
 * @module @deepseek-ai/dsh-client-ui-theme/client/theme-wavefront
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'

interface WaveState {
  x: number
  y: number
  maxR: number
  progress: number
  dir: number
  color: string
}

const WAVE_DURATION_SEC = 0.68

function prefersReducedMotion(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Resolve the active accent color from computed `ui-theme` CSS variables so
 * the wavefront always mirrors the active palette without hardcoded hexes.
 */
function readLiveAccentColor(): string {
  const computed = getComputedStyle(document.body)
  const accent = computed.getPropertyValue('--dsw-alias-state-business-primary').trim()
  if (accent.length > 0) return accent
  return computed.getPropertyValue('--dsw-alias-brand-primary').trim() || 'currentColor'
}

/**
 * Mount the optical wavefront canvas listener onto the client Cordis context.
 * No-ops safely in documentless Node test runs.
 * @param ctx - Client Cordis context.
 */
export function installThemeWavefront(ctx: ClientContext): void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || document.body === null) return

  let lastScheme: 'light' | 'dark' = document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
  let lastPointer: { x: number; y: number } | undefined
  let canvas: HTMLCanvasElement | undefined
  let rafId: number | undefined
  let lastFrameAt: number | undefined
  const waves: WaveState[] = []

  const ensureCanvas = (): HTMLCanvasElement | undefined => {
    if (document.body === null) return undefined
    if (canvas !== undefined) return canvas
    const el = document.createElement('canvas')
    el.setAttribute('aria-hidden', 'true')
    el.dataset.dshThemeWavefront = ''
    el.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:2000;pointer-events:none;'
    document.body.append(el)
    canvas = el
    return el
  }

  const draw = (now: number): void => {
    if (canvas === undefined) {
      rafId = undefined
      lastFrameAt = undefined
      return
    }
    const g = canvas.getContext('2d')
    if (g === null) {
      rafId = undefined
      lastFrameAt = undefined
      return
    }

    const dt = lastFrameAt === undefined ? 0.016 : Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000))
    lastFrameAt = now

    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = window.innerWidth
    const h = window.innerHeight
    const targetW = Math.round(w * dpr)
    const targetH = Math.round(h * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)

    for (let i = waves.length - 1; i >= 0; i -= 1) {
      const wv = waves[i]
      if (wv === undefined) continue
      wv.progress += (wv.dir * dt) / WAVE_DURATION_SEC
      if (wv.progress >= 1 || wv.progress <= 0) {
        waves.splice(i, 1)
        continue
      }
      const eased = 1 - Math.pow(1 - wv.progress, 3)
      const rad = Math.max(1, eased * wv.maxR)
      const alpha = Math.sin(wv.progress * Math.PI) * 0.48

      g.save()
      g.globalAlpha = alpha
      g.beginPath()
      g.arc(wv.x, wv.y, rad, 0, Math.PI * 2)
      g.strokeStyle = wv.color
      g.lineWidth = 1.6 + (1 - wv.progress) * 2.0
      g.stroke()
      g.restore()
    }

    if (waves.length > 0) {
      rafId = requestAnimationFrame(draw)
    } else {
      rafId = undefined
      lastFrameAt = undefined
      canvas.remove()
      canvas = undefined
    }
  }

  const onPointerDown = (event: PointerEvent): void => {
    lastPointer = { x: event.clientX, y: event.clientY }
  }

  ctx.effect(() => {
    window.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true })
    const offTheme = ctx.on('theme/change', (snapshot) => {
      const nextScheme = snapshot.active.colorScheme
      if (nextScheme === lastScheme) return
      lastScheme = nextScheme
      if (prefersReducedMotion() || typeof requestAnimationFrame === 'undefined') return
      if (ensureCanvas() === undefined) return
      const x = lastPointer?.x ?? window.innerWidth / 2
      const y = lastPointer?.y ?? 28
      const maxR = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y)) * 1.04
      if (waves.length > 0) {
        const prev = waves[waves.length - 1]
        if (prev !== undefined) prev.dir = -1.25
      }
      waves.push({ x, y, maxR, progress: 0.02, dir: 1, color: readLiveAccentColor() })
      if (rafId === undefined) {
        lastFrameAt = undefined
        rafId = requestAnimationFrame(draw)
      }
    })
    return () => {
      offTheme()
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      if (rafId !== undefined && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafId)
        rafId = undefined
      }
      lastFrameAt = undefined
      waves.length = 0
      canvas?.remove()
      canvas = undefined
    }
  }, 'ui-theme: optical wavefront transition')
}
