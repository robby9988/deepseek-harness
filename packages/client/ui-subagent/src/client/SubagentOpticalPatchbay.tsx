/**
 * Live 60fps Optical Signal Patchbay for `ui-subagent`.
 * Projects real `SubagentCatalogSnapshot['entries']` into glowing cubic Bezier
 * optical waveguides from ROOT to active/idle/completed subagents. Clicking any
 * node or its label opens that subagent session directly via `onSelect`.
 * @module @deepseek-ai/dsh-client-ui-subagent/client/SubagentOpticalPatchbay
 */
import { useEffect, useRef } from 'react'
import type { SubagentCatalogSnapshot } from './SubagentCatalog.tsx'
import css from './SubagentOpticalPatchbay.module.css'

export interface SubagentOpticalPatchbayProps {
  readonly entries: SubagentCatalogSnapshot['entries']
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

export function SubagentOpticalPatchbay({ entries, onSelect }: SubagentOpticalPatchbayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const layoutRef = useRef<NodePos[]>([])
  const hoverIdRef = useRef<string | null>(null)
  const redrawRef = useRef<(() => void) | null>(null)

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
        const isDark = document.body.hasAttribute('data-ds-dark-theme')
        const accent = isDark ? '#FF5C61' : '#4D6BFE'
        const okCol = isDark ? '#4FD18B' : '#158A52'
        const warnCol = isDark ? '#F0B454' : '#B06F10'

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

        const t = now * 0.001
        nodes.forEach((node, idx) => {
          const isRunning = node.activity === 'running'
          const col = isRunning ? accent : (node.activity === 'idle' ? warnCol : okCol)
          const cp1x = rootX + (node.x - rootX) * 0.45
          const cp2x = rootX + (node.x - rootX) * 0.55

          ctx.beginPath()
          ctx.moveTo(rootX, rootY)
          ctx.bezierCurveTo(cp1x, rootY, cp2x, node.y, node.x, node.y)
          ctx.strokeStyle = hoverIdRef.current === node.id || isRunning
            ? col
            : (isDark ? 'rgba(255,255,255,0.16)' : 'rgba(20,24,38,0.16)')
          ctx.lineWidth = hoverIdRef.current === node.id ? 1.7 : 1
          ctx.stroke()

          if (isRunning && !reduced) {
            const rawU = (t * 0.34 + idx * 0.29) % 1
            const u = rawU < 0.5 ? 2 * rawU * rawU : 1 - Math.pow(-2 * rawU + 2, 2) / 2
            const mt = 1 - u
            const px = mt * mt * mt * rootX + 3 * mt * mt * u * cp1x + 3 * mt * u * u * cp2x + u * u * u * node.x
            const py = mt * mt * mt * rootY + 3 * mt * mt * u * rootY + 3 * mt * u * u * node.y + u * u * u * node.y
            ctx.beginPath()
            ctx.arc(px, py, 3, 0, Math.PI * 2)
            ctx.fillStyle = col
            ctx.shadowColor = col
            ctx.shadowBlur = 10
            ctx.fill()
            ctx.shadowBlur = 0
          }

          ctx.beginPath()
          ctx.arc(node.x, node.y, 4.5, 0, Math.PI * 2)
          ctx.fillStyle = col
          ctx.fill()

          ctx.font = '500 10.5px "JetBrains Mono", monospace'
          ctx.fillStyle = hoverIdRef.current === node.id ? col : (isDark ? '#ECE8DF' : '#1E222B')
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(node.name, node.x + 10, node.y)
        })

        // Root node
        ctx.beginPath()
        ctx.arc(rootX, rootY, 5, 0, Math.PI * 2)
        ctx.fillStyle = accent
        ctx.fill()
        ctx.font = '600 9.5px "JetBrains Mono", monospace'
        ctx.fillStyle = isDark ? 'rgba(236,232,223,0.68)' : 'rgba(30,34,43,0.68)'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillText('ROOT', rootX, rootY + 10)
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
  }, [entries])

  if (entries.length === 0) return null

  const findHit = (x: number, y: number): NodePos | undefined =>
    layoutRef.current.find(n => x >= n.x - 14 && x <= n.maxX && Math.abs(n.y - y) <= 14)

  return (
    <div className={css.stage} data-subagent-patchbay="">
      <div className={css.legend}>OPTICAL PATCHBAY · {entries.length} AGENTS</div>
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
