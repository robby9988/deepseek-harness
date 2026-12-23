/**
 * Causal Loom: single-canvas 60fps HTML5 2D spatial causal DAG projection over
 * `TrajectoryTurnModel[]`. Reads live colors from `ui-theme` CSS custom
 * properties and routes all product-visible copy through `tLoom`.
 * @module @deepseek-ai/dsh-client-ui-trajectory/client/CausalLoomCanvas
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TrajectoryTurnModel } from './layout.ts'
import { tLoom } from './loom-locales.ts'
import type { TrajectoryCellKind, TrajectoryCellProps } from './trajectory-record.ts'
import css from './CausalLoomCanvas.module.css'

export interface CausalLoomCanvasProps {
  /** Projected trajectory turns from `deriveTrajectoryLayout`. */
  readonly turns: readonly TrajectoryTurnModel[]
  /** 1-based record indexes currently streaming in flight. */
  readonly streamingCells: ReadonlySet<number>
  /** Currently selected 1-based record index, if any. */
  readonly selectedIndex: number | null
  /** Notify TrajectoryView when a node is selected on the canvas. */
  readonly onSelectIndex: (index: number) => void
}

type LoomStatus = 'done' | 'running' | 'blocked'

interface RawLoomNode {
  readonly id: string
  readonly recordIndex: number
  readonly step: number
  readonly col: number
  readonly row: number
  readonly code: string
  readonly title: string
  readonly sub: string
  readonly status: LoomStatus
  readonly kind: TrajectoryCellKind
  readonly groupKey: string | null
}

interface RawLoomEdge {
  readonly from: string
  readonly to: string
}

interface ProjectedNode extends RawLoomNode {
  readonly tx: number
  readonly ty: number
  readonly isMacro?: boolean
}

interface CanvasPalette {
  readonly accent: string
  readonly success: string
  readonly warn: string
  readonly surface: string
  readonly surfaceMacro: string
  readonly border: string
  readonly borderSubtle: string
  readonly labelPrimary: string
  readonly labelTertiary: string
  readonly fontCode: string
  readonly fontBody: string
}

const NODE_W = 156
const NODE_H = 54
const COL_STEP = 196
const ROW_STEP = 82

function readCanvasPalette(): CanvasPalette {
  const s = getComputedStyle(document.body)
  const pick = (name: string, fallback: string): string => s.getPropertyValue(name).trim() || fallback
  return {
    accent: pick('--dsw-alias-trajectory-accent', 'currentColor'),
    success: pick('--dsw-alias-state-success-primary', 'currentColor'),
    warn: pick('--dsw-alias-state-warn-primary', 'currentColor'),
    surface: pick('--dsw-alias-bg-layer-1', 'Canvas'),
    surfaceMacro: pick('--dsw-alias-bg-layer-2', 'Canvas'),
    border: pick('--dsw-alias-border-l2', 'GrayText'),
    borderSubtle: pick('--dsw-alias-border-l1', 'GrayText'),
    labelPrimary: pick('--dsw-alias-label-primary', 'CanvasText'),
    labelTertiary: pick('--dsw-alias-label-tertiary', 'GrayText'),
    fontCode: pick('--ds-font-family-code', 'monospace'),
    fontBody: pick('--dsw-font-family', 'sans-serif'),
  }
}

function codeForKind(kind: TrajectoryCellKind, index: number): string {
  switch (kind) {
    case 'system': return 'SYS'
    case 'user': return `U-${String(index).padStart(2, '0')}`
    case 'context': return 'CTX'
    case 'compacted': return 'COMPACT'
    case 'message': return `M-${String(index).padStart(2, '0')}`
    case 'tool': return `TOOL-${String(index)}`
    case 'subtool': return `SUB-${String(index)}`
  }
}

function summarizeCell(cell: TrajectoryCellProps): string {
  const raw = cell.text.trim().replace(/\s+/g, ' ')
  if (raw.length === 0) return cell.kind.toUpperCase()
  return raw.length > 18 ? `${raw.slice(0, 17)}…` : raw
}

function detectBlocked(cell: TrajectoryCellProps, isStreaming: boolean): boolean {
  if (!isStreaming) return false
  if (cell.kind !== 'tool' && cell.kind !== 'subtool') return false
  const text = cell.text.toLowerCase()
  return text.includes('approval') || text.includes('confirm')
}

function buildRawGraph(
  turns: readonly TrajectoryTurnModel[],
  streamingCells: ReadonlySet<number>,
): { readonly nodes: readonly RawLoomNode[]; readonly edges: readonly RawLoomEdge[] } {
  const nodes: RawLoomNode[] = []
  const edges: RawLoomEdge[] = []
  let col = 0
  let step = 0
  let prevLayerIds: string[] = []

  for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
    const turn = turns[tIdx]
    if (turn === undefined) continue
    for (let gIdx = 0; gIdx < turn.groups.length; gIdx += 1) {
      const group = turn.groups[gIdx]
      if (group === undefined) continue
      const visibleCells = group.cells.filter(c => c.requestOnly !== true)
      if (visibleCells.length === 0) continue

      const currentLayerIds: string[] = []
      const isParallelTools = visibleCells.length > 1 && visibleCells.every(c => c.kind === 'tool' || c.kind === 'subtool')
      const groupKey = isParallelTools ? `g-${String(tIdx)}-${String(gIdx)}` : null

      visibleCells.forEach((cell, cIdx) => {
        step += 1
        const id = cell.recordId ?? `cell-${String(cell.index)}`
        const isStreaming = streamingCells.has(cell.index)
        const status: LoomStatus = detectBlocked(cell, isStreaming) ? 'blocked' : (isStreaming ? 'running' : 'done')
        const row = isParallelTools ? cIdx - (visibleCells.length - 1) / 2 : 0
        nodes.push({
          id,
          recordIndex: cell.index,
          step,
          col,
          row,
          code: codeForKind(cell.kind, cell.index),
          title: summarizeCell(cell),
          sub: `${group.title} · #${String(cell.index)}`,
          status,
          kind: cell.kind,
          groupKey,
        })
        currentLayerIds.push(id)
        for (const prevId of prevLayerIds) {
          edges.push({ from: prevId, to: id })
        }
      })

      prevLayerIds = currentLayerIds
      col += 1
    }
  }
  return { nodes, edges }
}

function projectGraph(
  rawNodes: readonly RawLoomNode[],
  rawEdges: readonly RawLoomEdge[],
  coarsened: boolean,
  maxStep: number,
  formatParallelGroup: (count: number) => string,
): { readonly nodes: readonly ProjectedNode[]; readonly edges: readonly RawLoomEdge[] } {
  const active = rawNodes.filter(n => n.step <= maxStep)
  const idMap = new Map<string, string>()
  const nodes: ProjectedNode[] = []

  if (!coarsened) {
    for (const n of active) {
      idMap.set(n.id, n.id)
      nodes.push({ ...n, tx: n.col * COL_STEP + 24, ty: n.row * ROW_STEP + 140 })
    }
  } else {
    const grouped = new Map<string, RawLoomNode[]>()
    for (const n of active) {
      if (n.groupKey !== null) {
        const list = grouped.get(n.groupKey) ?? []
        list.push(n)
        grouped.set(n.groupKey, list)
      } else {
        idMap.set(n.id, n.id)
        nodes.push({ ...n, tx: n.col * COL_STEP + 24, ty: n.row * ROW_STEP + 140 })
      }
    }
    for (const [key, members] of grouped) {
      const first = members[0]
      if (first === undefined) continue
      const macroId = `macro-${key}`
      for (const m of members) idMap.set(m.id, macroId)
      const blocked = members.some(m => m.status === 'blocked')
      const running = members.some(m => m.status === 'running')
      nodes.push({
        id: macroId,
        recordIndex: first.recordIndex,
        step: first.step,
        col: first.col,
        row: 0,
        code: 'MACRO',
        title: formatParallelGroup(members.length),
        sub: members.map(m => m.code).slice(0, 3).join(' + '),
        status: blocked ? 'blocked' : (running ? 'running' : 'done'),
        kind: 'tool',
        groupKey: key,
        isMacro: true,
        tx: first.col * COL_STEP + 24,
        ty: 140,
      })
    }
  }

  const seen = new Set<string>()
  const edges: RawLoomEdge[] = []
  for (const e of rawEdges) {
    const from = idMap.get(e.from)
    const to = idMap.get(e.to)
    if (from === undefined || to === undefined || from === to) continue
    const key = `${from}->${to}`
    if (seen.has(key)) continue
    seen.add(key)
    edges.push({ from, to })
  }
  return { nodes, edges }
}

function getCausalCone(focusId: string, edges: readonly RawLoomEdge[]): {
  readonly nodes: ReadonlySet<string>
  readonly edges: ReadonlySet<number>
} {
  const relatedNodes = new Set<string>([focusId])
  const relatedEdges = new Set<number>()
  let queue: string[] = [focusId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) continue
    edges.forEach((e, idx) => {
      if (e.to === cur && !relatedEdges.has(idx)) {
        relatedEdges.add(idx)
        if (!relatedNodes.has(e.from)) {
          relatedNodes.add(e.from)
          queue.push(e.from)
        }
      }
    })
  }
  queue = [focusId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) continue
    edges.forEach((e, idx) => {
      if (e.from === cur && !relatedEdges.has(idx)) {
        relatedEdges.add(idx)
        if (!relatedNodes.has(e.to)) {
          relatedNodes.add(e.to)
          queue.push(e.to)
        }
      }
    })
  }
  return { nodes: relatedNodes, edges: relatedEdges }
}

function sampleCubic(
  x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, u: number,
): { readonly x: number; readonly y: number } {
  const mt = 1 - u
  return {
    x: mt * mt * mt * x0 + 3 * mt * mt * u * x1 + 3 * mt * u * u * x2 + u * u * u * x3,
    y: mt * mt * mt * y0 + 3 * mt * mt * u * y1 + 3 * mt * u * u * y2 + u * u * u * y3,
  }
}

/**
 * Interactive 60fps Causal Loom canvas for `ui-trajectory`.
 * @param props - Trajectory turns, streaming cell indexes, and selection callback.
 * @returns The causal DAG canvas panel.
 */
export function CausalLoomCanvas({
  turns,
  streamingCells,
  selectedIndex,
  onSelectIndex,
}: CausalLoomCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [coarsened, setCoarsened] = useState(false)
  const [zoomPct, setZoomPct] = useState(100)
  const [playing, setPlaying] = useState(false)

  const rawGraph = useMemo(() => buildRawGraph(turns, streamingCells), [turns, streamingCells])
  const totalSteps = Math.max(1, rawGraph.nodes.length)
  const [maxStep, setMaxStep] = useState(totalSteps)

  useEffect(() => {
    setMaxStep(prev => (prev >= totalSteps - 1 ? totalSteps : Math.min(prev, totalSteps)))
  }, [totalSteps])

  const formatParallelGroup = useCallback(
    (count: number) => tLoom('loom.parallelGroup', { count }),
    [],
  )

  const projected = useMemo(
    () => projectGraph(rawGraph.nodes, rawGraph.edges, coarsened, maxStep, formatParallelGroup),
    [rawGraph, coarsened, maxStep, formatParallelGroup],
  )

  const camRef = useRef({ x: 24, y: 24, scale: 0.9 })
  const posCacheRef = useRef(new Map<string, { x: number; y: number }>())
  const hoverIdRef = useRef<string | null>(null)
  const redrawRef = useRef<(() => void) | null>(null)
  const dragRef = useRef<{ active: boolean; sx: number; sy: number; cx: number; cy: number }>({
    active: false, sx: 0, sy: 0, cx: 0, cy: 0,
  })

  const selectedId = useMemo(() => {
    if (selectedIndex === null) return projected.nodes[projected.nodes.length - 1]?.id ?? null
    return projected.nodes.find(n => n.recordIndex === selectedIndex)?.id ?? null
  }, [projected.nodes, selectedIndex])

  const fitCamera = useCallback(() => {
    const canvas = canvasRef.current
    if (canvas === null || projected.nodes.length === 0) return
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const minX = Math.min(...projected.nodes.map(n => n.tx))
    const maxX = Math.max(...projected.nodes.map(n => n.tx + NODE_W))
    const minY = Math.min(...projected.nodes.map(n => n.ty))
    const maxY = Math.max(...projected.nodes.map(n => n.ty + NODE_H))
    const pad = 32
    const sx = (rect.width - pad * 2) / Math.max(1, maxX - minX)
    const sy = (rect.height - pad * 2) / Math.max(1, maxY - minY)
    const scale = Math.max(0.42, Math.min(1.08, Math.min(sx, sy)))
    camRef.current = {
      scale,
      x: (rect.width - (maxX - minX) * scale) / 2 - minX * scale,
      y: (rect.height - (maxY - minY) * scale) / 2 - minY * scale,
    }
    setZoomPct(Math.round(scale * 100))
    redrawRef.current?.()
  }, [projected.nodes])

  useEffect(() => {
    fitCamera()
  }, [fitCamera])

  useEffect(() => {
    if (!playing) return
    const id = setInterval(() => {
      setMaxStep((cur) => {
        if (cur >= totalSteps) {
          setPlaying(false)
          return totalSteps
        }
        return cur + 1
      })
    }, 520)
    return () => { clearInterval(id) }
  }, [playing, totalSteps])

  const zoomAt = useCallback((factor: number, sx: number, sy: number) => {
    const cam = camRef.current
    const next = Math.max(0.38, Math.min(1.85, cam.scale * factor))
    const wx = (sx - cam.x) / cam.scale
    const wy = (sy - cam.y) / cam.scale
    camRef.current = { scale: next, x: sx - wx * next, y: sy - wy * next }
    setZoomPct(Math.round(next * 100))
    redrawRef.current?.()
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const r = canvas.getBoundingClientRect()
      zoomAt(event.deltaY < 0 ? 1.1 : 0.91, event.clientX - r.left, event.clientY - r.top)
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => { canvas.removeEventListener('wheel', onWheel) }
  }, [zoomAt])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    const reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
    let rafId = 0

    const activeIds = new Set(projected.nodes.map(n => n.id))
    for (const id of posCacheRef.current.keys()) {
      if (!activeIds.has(id)) posCacheRef.current.delete(id)
    }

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
        const pal = readCanvasPalette()
        const cam = camRef.current

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, rect.width, rect.height)

        ctx.save()
        ctx.translate(cam.x, cam.y)
        ctx.scale(cam.scale, cam.scale)

        const grid = 28
        const startX = Math.floor((-cam.x / cam.scale) / grid) * grid
        const endX = (-cam.x + rect.width) / cam.scale
        const startY = Math.floor((-cam.y / cam.scale) / grid) * grid
        const endY = (-cam.y + rect.height) / cam.scale
        ctx.fillStyle = pal.borderSubtle
        for (let gx = startX; gx < endX; gx += grid) {
          for (let gy = startY; gy < endY; gy += grid) {
            ctx.fillRect(gx, gy, 1.2, 1.2)
          }
        }

        const nodeMap = new Map<string, ProjectedNode & { x: number; y: number }>()
        for (const n of projected.nodes) {
          let p = posCacheRef.current.get(n.id)
          if (p === undefined) {
            p = { x: n.tx, y: n.ty }
            posCacheRef.current.set(n.id, p)
          } else if (reduced) {
            p.x = n.tx
            p.y = n.ty
          } else {
            p.x += (n.tx - p.x) * 0.14
            p.y += (n.ty - p.y) * 0.14
          }
          nodeMap.set(n.id, { ...n, x: p.x, y: p.y })
        }

        const focusId = hoverIdRef.current ?? selectedId
        const cone = focusId !== null && nodeMap.has(focusId) ? getCausalCone(focusId, projected.edges) : null
        const timePhase = now * 0.00055
        const breath = 0.5 + 0.5 * Math.sin(now * 0.0052)

        projected.edges.forEach((e, idx) => {
          const a = nodeMap.get(e.from)
          const b = nodeMap.get(e.to)
          if (a === undefined || b === undefined) return
          const x0 = a.x + NODE_W
          const y0 = a.y + NODE_H / 2
          const x3 = b.x
          const y3 = b.y + NODE_H / 2
          const dx = Math.max(40, Math.abs(x3 - x0) * 0.48)
          const x1 = x0 + dx
          const x2 = x3 - dx
          const inCone = cone === null || cone.edges.has(idx)
          const isBlocked = b.status === 'blocked'

          ctx.save()
          ctx.globalAlpha = inCone ? (isBlocked ? 0.55 + breath * 0.35 : 0.72) : 0.2
          ctx.beginPath()
          ctx.moveTo(x0, y0)
          ctx.bezierCurveTo(x1, y0, x2, y3, x3, y3)
          ctx.strokeStyle = isBlocked
            ? pal.warn
            : (inCone && focusId !== null ? pal.accent : pal.border)
          ctx.lineWidth = inCone && focusId !== null ? 1.35 : 0.85
          ctx.stroke()

          if (!reduced && inCone) {
            if (isBlocked) {
              const mid = sampleCubic(x0, y0, x1, y0, x2, y3, x3, y3, 0.5)
              ctx.beginPath()
              ctx.arc(mid.x, mid.y, 2.5 + breath * 1.5, 0, Math.PI * 2)
              ctx.fillStyle = pal.warn
              ctx.fill()
            } else {
              const uRaw = (timePhase + idx * 0.19) % 1
              const u = uRaw < 0.5 ? 2 * uRaw * uRaw : 1 - Math.pow(-2 * uRaw + 2, 2) / 2
              const head = sampleCubic(x0, y0, x1, y0, x2, y3, x3, y3, u)
              const pCol = b.status === 'running' ? pal.accent : pal.success
              ctx.globalAlpha = 0.9
              ctx.beginPath()
              ctx.arc(head.x, head.y, 2.6, 0, Math.PI * 2)
              ctx.fillStyle = pCol
              ctx.fill()
            }
          }
          ctx.restore()
        })

        for (const n of nodeMap.values()) {
          const inCone = cone === null || cone.nodes.has(n.id)
          const isSel = n.id === selectedId
          const isHov = n.id === hoverIdRef.current
          const stCol = n.status === 'blocked' ? pal.warn : (n.status === 'running' ? pal.accent : pal.success)

          ctx.save()
          ctx.globalAlpha = inCone ? 1 : 0.34
          if (n.status === 'blocked') {
            const pad = 2.5 + breath * 3
            ctx.save()
            ctx.globalAlpha = 0.3 + breath * 0.35
            ctx.strokeStyle = pal.warn
            ctx.lineWidth = 1.1
            ctx.strokeRect(n.x - pad, n.y - pad, NODE_W + pad * 2, NODE_H + pad * 2)
            ctx.restore()
          }
          ctx.fillStyle = n.isMacro === true ? pal.surfaceMacro : pal.surface
          ctx.fillRect(n.x, n.y, NODE_W, NODE_H)
          ctx.strokeStyle = isSel || isHov ? stCol : pal.border
          ctx.lineWidth = isSel ? 1.3 : 0.75
          ctx.strokeRect(n.x, n.y, NODE_W, NODE_H)

          ctx.beginPath()
          ctx.arc(n.x + 12, n.y + 13, 3, 0, Math.PI * 2)
          ctx.fillStyle = stCol
          ctx.fill()

          ctx.font = `600 9.5px ${pal.fontCode}`
          ctx.fillStyle = stCol
          ctx.fillText(n.code, n.x + 20, n.y + 16)
          ctx.font = `500 11.5px ${pal.fontBody}`
          ctx.fillStyle = pal.labelPrimary
          ctx.fillText(n.title, n.x + 10, n.y + 33)
          ctx.font = `400 9.5px ${pal.fontCode}`
          ctx.fillStyle = pal.labelTertiary
          ctx.fillText(n.sub.slice(0, 22), n.x + 10, n.y + 46)
          ctx.restore()
        }

        ctx.restore()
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
  }, [projected, selectedId])

  const hitTest = useCallback((clientX: number, clientY: number): ProjectedNode | null => {
    const canvas = canvasRef.current
    if (canvas === null) return null
    const r = canvas.getBoundingClientRect()
    const cam = camRef.current
    const wx = (clientX - r.left - cam.x) / cam.scale
    const wy = (clientY - r.top - cam.y) / cam.scale
    for (const n of projected.nodes) {
      const p = posCacheRef.current.get(n.id) ?? { x: n.tx, y: n.ty }
      if (wx >= p.x && wx <= p.x + NODE_W && wy >= p.y && wy <= p.y + NODE_H) return n
    }
    return null
  }, [projected.nodes])

  return (
    <div className={css.wrap} data-causal-loom="">
      <div className={css.toolbar}>
        <div className={css.controls}>
          <button
            type="button"
            className={css.btn}
            aria-pressed={coarsened}
            onClick={() => { setCoarsened(v => !v) }}
          >
            {tLoom('loom.coarsen')}
          </button>
          <button type="button" className={css.btn} onClick={fitCamera}>
            {tLoom('loom.fitView')}
          </button>
          <button
            type="button"
            className={css.btn}
            aria-label={tLoom('loom.zoomOut')}
            onClick={() => {
              const r = canvasRef.current?.getBoundingClientRect()
              if (r !== undefined) zoomAt(0.84, r.width / 2, r.height / 2)
            }}
          >
            -
          </button>
          <span className={css.zoomReadout}>{`${String(zoomPct)}%`}</span>
          <button
            type="button"
            className={css.btn}
            aria-label={tLoom('loom.zoomIn')}
            onClick={() => {
              const r = canvasRef.current?.getBoundingClientRect()
              if (r !== undefined) zoomAt(1.18, r.width / 2, r.height / 2)
            }}
          >
            +
          </button>
        </div>
        <span className={css.hint}>{tLoom('loom.nodesCount', { count: projected.nodes.length })}</span>
      </div>

      <div className={css.stage}>
        <canvas
          ref={canvasRef}
          className={css.canvas}
          onPointerDown={(e) => {
            const hit = hitTest(e.clientX, e.clientY)
            if (hit !== null) {
              onSelectIndex(hit.recordIndex)
              return
            }
            dragRef.current = {
              active: true, sx: e.clientX, sy: e.clientY, cx: camRef.current.x, cy: camRef.current.y,
            }
            e.currentTarget.style.cursor = 'grabbing'
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (dragRef.current.active) {
              camRef.current.x = dragRef.current.cx + (e.clientX - dragRef.current.sx)
              camRef.current.y = dragRef.current.cy + (e.clientY - dragRef.current.sy)
              redrawRef.current?.()
              return
            }
            const hit = hitTest(e.clientX, e.clientY)
            const nextHover = hit?.id ?? null
            if (hoverIdRef.current !== nextHover) {
              hoverIdRef.current = nextHover
              redrawRef.current?.()
            }
            e.currentTarget.style.cursor = hit !== null ? 'pointer' : 'grab'
          }}
          onPointerUp={(e) => {
            dragRef.current.active = false
            e.currentTarget.style.cursor = 'grab'
          }}
          onPointerCancel={(e) => {
            dragRef.current.active = false
            e.currentTarget.style.cursor = 'grab'
          }}
          onPointerLeave={() => {
            dragRef.current.active = false
            if (hoverIdRef.current !== null) {
              hoverIdRef.current = null
              redrawRef.current?.()
            }
          }}
        />
      </div>

      <div className={css.timeline}>
        <button
          type="button"
          className={css.btn}
          onClick={() => {
            if (playing) {
              setPlaying(false)
              return
            }
            setMaxStep(1)
            setPlaying(true)
          }}
        >
          {playing ? tLoom('loom.pause') : tLoom('loom.play')}
        </button>
        <input
          type="range"
          className={css.range}
          min={1}
          max={totalSteps}
          value={maxStep}
          onChange={(e) => { setMaxStep(Number(e.target.value)) }}
          aria-label={tLoom('loom.timelineAria')}
        />
        <span className={css.stepReadout}>
          {tLoom('loom.stepProgress', { current: maxStep, total: totalSteps })}
        </span>
      </div>
    </div>
  )
}
