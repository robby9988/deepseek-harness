/**
 * Causal Loom (因果织机): Pure single-canvas 60fps HTML5 2D spatial causal DAG
 * projection over `TrajectoryTurnModel[]`.
 *
 * 5-step optical render pipeline:
 * 1. DPR physical pixel calibration (`Math.min(2, devicePixelRatio)`).
 * 2. 2D camera pan & cursor-anchored wheel zoom + world dot-matrix reticle.
 * 3. Cubic Bezier causal edges B(t) with streaming comet packets & amber breathing interlock.
 * 4. Immutable graph -> pure-function coarsening projection + exponential damping (`* 0.14`).
 * 5. Inverse-transform zero-DOM hit-testing + upstream/downstream causal attribution cone.
 *
 * @module @deepseek-ai/dsh-client-ui-trajectory/client/CausalLoomCanvas
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TrajectoryTurnModel } from './layout.ts'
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

const NODE_W = 156
const NODE_H = 54
const COL_STEP = 196
const ROW_STEP = 82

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
  return text.includes('approval') || text.includes('confirm') || text.includes('审批')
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
        title: `并发工具组 (${String(members.length)})`,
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

/** Interactive 60fps Causal Loom canvas for `ui-trajectory`. */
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

  const projected = useMemo(
    () => projectGraph(rawGraph.nodes, rawGraph.edges, coarsened, maxStep),
    [rawGraph, coarsened, maxStep],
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

  // Playback timer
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

  // Non-passive wheel listener for cursor-anchored zoom without passive preventDefault warnings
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

  // Main 60fps 5-Step Canvas Render Loop (with on-demand redraw support for reduced-motion)
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    const reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
    let rafId = 0

    // Prune stale cached coordinates when graph shrinks or changes session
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
        const isDark = document.body.hasAttribute('data-ds-dark-theme')
        const accent = isDark ? '#FF5C61' : '#4D6BFE'
        const okCol = isDark ? '#4FD18B' : '#158A52'
        const warnCol = isDark ? '#F0B454' : '#B06F10'
        const cam = camRef.current

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, rect.width, rect.height)

        ctx.save()
        ctx.translate(cam.x, cam.y)
        ctx.scale(cam.scale, cam.scale)

        // World dot-matrix reticle
        const grid = 28
        const startX = Math.floor((-cam.x / cam.scale) / grid) * grid
        const endX = (-cam.x + rect.width) / cam.scale
        const startY = Math.floor((-cam.y / cam.scale) / grid) * grid
        const endY = (-cam.y + rect.height) / cam.scale
        ctx.fillStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(20,24,38,0.09)'
        for (let gx = startX; gx < endX; gx += grid) {
          for (let gy = startY; gy < endY; gy += grid) {
            ctx.fillRect(gx, gy, 1.2, 1.2)
          }
        }

        // Exponential damping projection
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
        const t = now * 0.00055
        const breath = 0.5 + 0.5 * Math.sin(now * 0.0052)

        // Cubic Bezier edges & causal packets B(t) with short comet trails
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
          const alpha = inCone ? 1 : 0.22
          const isBlocked = b.status === 'blocked'

          ctx.beginPath()
          ctx.moveTo(x0, y0)
          ctx.bezierCurveTo(x1, y0, x2, y3, x3, y3)
          ctx.strokeStyle = isBlocked
            ? (isDark ? `rgba(240,180,84,${String((0.38 + breath * 0.35) * alpha)})` : `rgba(176,111,16,${String((0.38 + breath * 0.35) * alpha)})`)
            : (inCone && focusId !== null
              ? (isDark ? `rgba(255,92,97,${String(0.65 * alpha)})` : `rgba(77,107,254,${String(0.65 * alpha)})`)
              : (isDark ? `rgba(255,255,255,${String(0.18 * alpha)})` : `rgba(20,24,38,${String(0.2 * alpha)})`))
          ctx.lineWidth = inCone && focusId !== null ? 1.35 : 0.85
          ctx.stroke()

          if (!reduced && inCone) {
            if (isBlocked) {
              const mid = sampleCubic(x0, y0, x1, y0, x2, y3, x3, y3, 0.5)
              ctx.beginPath()
              ctx.arc(mid.x, mid.y, 2.5 + breath * 1.8, 0, Math.PI * 2)
              ctx.fillStyle = warnCol
              ctx.shadowColor = warnCol
              ctx.shadowBlur = 8
              ctx.fill()
              ctx.shadowBlur = 0
            } else {
              const uRaw = (t + idx * 0.19) % 1
              const u = uRaw < 0.5 ? 2 * uRaw * uRaw : 1 - Math.pow(-2 * uRaw + 2, 2) / 2
              const head = sampleCubic(x0, y0, x1, y0, x2, y3, x3, y3, u)
              const tail = sampleCubic(x0, y0, x1, y0, x2, y3, x3, y3, Math.max(0, u - 0.08))
              const pCol = b.status === 'running' ? accent : okCol
              const grad = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y)
              grad.addColorStop(0, 'rgba(0,0,0,0)')
              grad.addColorStop(1, pCol)
              ctx.beginPath()
              ctx.moveTo(tail.x, tail.y)
              ctx.lineTo(head.x, head.y)
              ctx.strokeStyle = grad
              ctx.lineWidth = 2.2
              ctx.stroke()

              ctx.beginPath()
              ctx.arc(head.x, head.y, 2.8, 0, Math.PI * 2)
              ctx.fillStyle = pCol
              ctx.shadowColor = pCol
              ctx.shadowBlur = 8
              ctx.fill()
              ctx.shadowBlur = 0
            }
          }
        })

        // Nodes
        for (const n of nodeMap.values()) {
          const inCone = cone === null || cone.nodes.has(n.id)
          const isSel = n.id === selectedId
          const isHov = n.id === hoverIdRef.current
          const stCol = n.status === 'blocked' ? warnCol : (n.status === 'running' ? accent : okCol)

          ctx.save()
          ctx.globalAlpha = inCone ? 1 : 0.34
          if (n.status === 'blocked') {
            const pad = 2.5 + breath * 3.5
            ctx.strokeStyle = isDark ? `rgba(240,180,84,${String(0.24 + breath * 0.38)})` : `rgba(176,111,16,${String(0.24 + breath * 0.38)})`
            ctx.lineWidth = 1.2
            ctx.strokeRect(n.x - pad, n.y - pad, NODE_W + pad * 2, NODE_H + pad * 2)
          }
          ctx.fillStyle = isDark ? (n.isMacro === true ? '#1D1819' : '#161415') : (n.isMacro === true ? '#F6F7FC' : '#FFFFFF')
          ctx.fillRect(n.x, n.y, NODE_W, NODE_H)
          ctx.fillStyle = isDark ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.92)'
          ctx.fillRect(n.x, n.y, NODE_W, 1)
          ctx.fillStyle = stCol
          ctx.fillRect(n.x, n.y, 2.5, NODE_H)
          ctx.strokeStyle = isSel || isHov ? stCol : (isDark ? 'rgba(255,255,255,0.14)' : 'rgba(20,24,38,0.16)')
          ctx.lineWidth = isSel ? 1.2 : 0.6
          ctx.strokeRect(n.x, n.y, NODE_W, NODE_H)

          ctx.font = '600 9.5px "JetBrains Mono", monospace'
          ctx.fillStyle = stCol
          ctx.fillText(n.code, n.x + 10, n.y + 16)
          ctx.font = '600 11.5px "Noto Serif SC", sans-serif'
          ctx.fillStyle = isDark ? '#F1EDE6' : '#1A1E28'
          ctx.fillText(n.title, n.x + 10, n.y + 33)
          ctx.font = '400 9.5px "JetBrains Mono", monospace'
          ctx.fillStyle = isDark ? 'rgba(241,237,230,0.52)' : 'rgba(26,30,40,0.55)'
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
            粗粒化折叠 · Coarsen
          </button>
          <button type="button" className={css.btn} onClick={fitCamera}>适配居中</button>
          <button
            type="button"
            className={css.btn}
            aria-label="缩小画布"
            onClick={() => {
              const r = canvasRef.current?.getBoundingClientRect()
              if (r !== undefined) zoomAt(0.84, r.width / 2, r.height / 2)
            }}
          >−</button>
          <span className={css.zoomReadout}>{zoomPct}%</span>
          <button
            type="button"
            className={css.btn}
            aria-label="放大画布"
            onClick={() => {
              const r = canvasRef.current?.getBoundingClientRect()
              if (r !== undefined) zoomAt(1.18, r.width / 2, r.height / 2)
            }}
          >+</button>
        </div>
        <span className={css.hint}>CAUSAL LOOM · {projected.nodes.length} NODES</span>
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
          {playing ? '⏸ 暂停' : '▶ 回放'}
        </button>
        <input
          type="range"
          className={css.range}
          min={1}
          max={totalSteps}
          value={maxStep}
          onChange={(e) => { setMaxStep(Number(e.target.value)) }}
          aria-label="因果时序回放条"
        />
        <span className={css.stepReadout}>STEP {maxStep} / {totalSteps}</span>
      </div>
    </div>
  )
}
