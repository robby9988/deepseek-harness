/**
 * Live 60fps Optical Signal Patchbay for `ui-subagent`.
 * Projects `SubagentCatalogSnapshot['entries']` into cubic Bezier waveguides
 * from the root session to subagents. Reads all colors dynamically from
 * `ui-theme` CSS custom properties and routes all copy through `tPatchbay`.
 * @module @deepseek-ai/dsh-client-ui-subagent/client/SubagentOpticalPatchbay
 */
import { useEffect, useRef } from 'react'
import type { SubagentCatalogSnapshot } from './SubagentCatalog.tsx'
import { tPatchbay } from './patchbay-locales.ts'
import css from './SubagentOpticalPatchbay.module.css'

export interface SubagentOpticalPatchbayProps {
  /** Ordered subagent catalog entries. */
  readonly entries: SubagentCatalogSnapshot['entries']
  /** Open the clicked subagent session. */
  readonly onSelect: (sessionId: string) => void
}

interface NodePos {
  readonly id: string
  readonly name: string
  readonly activity: string
  readonly x: number
  readonly y: number
  readonly maxX: number
}

interface PatchbayPalette {
  readonly accent: string
  readonly success: string
  readonly warn: string
  readonly border: string
  readonly labelPrimary: string
  readonly labelSecondary: string
  readonly fontCode: string
}

function readPatchbayPalette(): PatchbayPalette {
  const s = getComputedStyle(document.body)
  const pick = (name: string, fallback: string): string => s.getPropertyValue(name).trim() || fallback
  return {
    accent: pick('--dsw-alias-state-business-primary', 'currentColor'),
    success: pick('--dsw-alias-state-success-primary', 'currentColor'),
    warn: pick('--dsw-alias-state-warn-primary', 'currentColor'),
    border: pick('--dsw-alias-border-l2', 'GrayText'),
    labelPrimary: pick('--dsw-alias-label-primary', 'CanvasText'),
    labelSecondary: pick('--dsw-alias-label-secondary', 'GrayText'),
    fontCode: pick('--ds-font-family-code', 'monospace'),
  }
}

/**
 * Interactive optical patchbay canvas projecting root-to-subagent links.
 * @param props - Ordered subagent entries and click callback.
 * @returns The optical patchbay canvas, or null when no entries exist.
 */
export function SubagentOpticalPatchbay({ entries, onSelect }: SubagentOpticalPatchbayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const layoutRef = useRef<NodePos[]>([])
  const hoverIdRef = useRef<string | null>(null)
  const redrawRef = useRef<(() => void) | null>(null)
  const rootLabel = tPatchbay('patchbay.root')

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || entries.length === 0) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    const reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
    let rafId = 0

    const visible = entries.slice(0, 5)

    const draw = (now: number): void => {
      rafId = 0
      const rect = canvas.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const tw = Math.round(rect.width * dpr)
        const th = Math.round(rect.height * dpr)
        if (canvas.width !== tw || canvas.height !== th) {
          canvas.width = tw
          canvas.height = th
        }
        const w = rect.width
        const h = rect.height
        const pal = readPatchbayPalette()

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, w, h)

        const rootX = 36
        const rootY = h * 0.5
        const targetX = Math.max(120, w - 112)
        const nodes: NodePos[] = visible.map((entry, idx) => ({
          id: entry.id,
          name: entry.name.length > 14 ? `${entry.name.slice(0, 13)}…` : entry.name,
          activity: entry.activity,
          x: targetX,
          y: visible.length === 1 ? h * 0.5 : 24 + (idx * (h - 48)) / (visible.length - 1),
          maxX: w - 6,
        }))
        layoutRef.current = nodes

        const timePhase = now * 0.001
        nodes.forEach((node, idx) => {
          const isRunning = node.activity === 'running'
          const col = isRunning ? pal.accent : (node.activity === 'idle' ? pal.warn : pal.success)
          const cp1x = rootX + (node.x - rootX) * 0.45
          const cp2x = rootX + (node.x - rootX) * 0.55

          ctx.beginPath()
          ctx.moveTo(rootX, rootY)
          ctx.bezierCurveTo(cp1x, rootY, cp2x, node.y, node.x, node.y)
          ctx.strokeStyle = hoverIdRef.current === node.id || isRunning ? col : pal.border
          ctx.lineWidth = hoverIdRef.current === node.id ? 1.6 : 1
          ctx.stroke()

          if (isRunning && !reduced) {
            const rawU = (timePhase * 0.34 + idx * 0.29) % 1
            const u = rawU < 0.5 ? 2 * rawU * rawU : 1 - Math.pow(-2 * rawU + 2, 2) / 2
            const mt = 1 - u
            const px = mt * mt * mt * rootX + 3 * mt * mt * u * cp1x + 3 * mt * u * u * cp2x + u * u * u * node.x
            const py = mt * mt * mt * rootY + 3 * mt * mt * u * rootY + 3 * mt * u * u * node.y + u * u * u * node.y
            ctx.beginPath()
            ctx.arc(px, py, 2.8, 0, Math.PI * 2)
            ctx.fillStyle = col
            ctx.fill()
          }

          ctx.beginPath()
          ctx.arc(node.x, node.y, 4, 0, Math.PI * 2)
          ctx.fillStyle = col
          ctx.fill()

          ctx.font = `500 10.5px ${pal.fontCode}`
          ctx.fillStyle = hoverIdRef.current === node.id ? col : pal.labelPrimary
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(node.name, node.x + 10, node.y)
        })

        ctx.beginPath()
        ctx.arc(rootX, rootY, 4.5, 0, Math.PI * 2)
        ctx.fillStyle = pal.accent
        ctx.fill()
        ctx.font = `600 9.5px ${pal.fontCode}`
        ctx.fillStyle = pal.labelSecondary
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillText(rootLabel, rootX, rootY + 10)
      }
      if (!reduced) rafId = requestAnimationFrame(draw)
    }

    const scheduleDraw = (): void => {
      if (rafId === 0) rafId = requestAnimationFrame(draw)
    }
    redrawRef.current = scheduleDraw
    scheduleDraw()

    return () => {
      redrawRef.current = null
      if (rafId !== 0) cancelAnimationFrame(rafId)
    }
  }, [entries, rootLabel])

  if (entries.length === 0) return null

  const findHit = (x: number, y: number): NodePos | undefined =>
    layoutRef.current.find(n => x >= n.x - 14 && x <= n.maxX && Math.abs(n.y - y) <= 14)

  return (
    <div className={css.stage} data-subagent-patchbay="">
      <div className={css.legend}>{tPatchbay('patchbay.legend', { count: entries.length })}</div>
      <canvas
        ref={canvasRef}
        className={css.canvas}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const hit = findHit(e.clientX - r.left, e.clientY - r.top)
          const nextHover = hit?.id ?? null
          if (hoverIdRef.current !== nextHover) {
            hoverIdRef.current = nextHover
            redrawRef.current?.()
          }
          e.currentTarget.style.cursor = hit !== undefined ? 'pointer' : 'default'
        }}
        onPointerLeave={(e) => {
          e.currentTarget.style.cursor = 'default'
          if (hoverIdRef.current !== null) {
            hoverIdRef.current = null
            redrawRef.current?.()
          }
        }}
        onPointerDown={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const hit = findHit(e.clientX - r.left, e.clientY - r.top)
          if (hit !== undefined) onSelect(hit.id)
        }}
      />
    </div>
  )
}
