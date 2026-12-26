import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import {
  ANNOTATE_COLORS,
  clampRect,
  compositeAnnotatedImage,
  derivePngFileName,
  drawStroke,
  isCropValid,
  normalizeRect,
  strokeWidthForCrop,
  toImagePoint,
} from './annotate-geometry.ts'
import type { AnnotatePoint, AnnotateRect, AnnotateStroke, AnnotateTool } from './annotate-geometry.ts'
import css from './ImageAnnotateModal.module.css'

/** Localized strings consumed by {@link ImageAnnotateModal}. */
export interface ImageAnnotateLabels {
  readonly dialog: string
  readonly pen: string
  readonly rect: string
  readonly arrow: string
  readonly crop: string
  readonly applyCrop: string
  readonly colorRed: string
  readonly colorBlue: string
  readonly colorAmber: string
  readonly undo: string
  readonly reset: string
  readonly save: string
  readonly cancel: string
  readonly loadFailed: string
  readonly exportFailed: string
}

/** Props for the in-place draft image annotator and cropper dialog. */
export interface ImageAnnotateModalProps {
  /** Portal component targeting the document body. */
  readonly Portal: ComponentType<{ children: ReactNode }>
  /** Preview URL of the draft image to edit. */
  readonly src: string
  /** Original file name used when deriving the exported PNG name. */
  readonly fileName: string
  /** Localized labels for every control and error state. */
  readonly labels: ImageAnnotateLabels
  /** Save callback; returns an error message to keep the dialog open, or null on success. */
  readonly onSave: (file: File) => string | null
  /** Close without modifying the draft image. */
  readonly onClose: () => void
}

/** Color swatch button label resolver without hardcoded UI text. */
function colorLabel(color: (typeof ANNOTATE_COLORS)[number], labels: ImageAnnotateLabels): string {
  switch (color) {
    case '#E62E2D': return labels.colorRed
    case '#002FA7': return labels.colorBlue
    case '#D97706': return labels.colorAmber
  }
}

/**
 * In-place Canvas editor for draft images supporting pen, rectangle, arrow, crop,
 * color selection, undo (Ctrl/Cmd+Z), reset, and PNG export.
 */
export function ImageAnnotateModal({
  Portal, src, fileName, labels, onSave, onClose,
}: ImageAnnotateModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null)
  const [crop, setCrop] = useState<AnnotateRect | null>(null)
  const [pendingCrop, setPendingCrop] = useState<AnnotateRect | null>(null)
  const [tool, setTool] = useState<AnnotateTool>('pen')
  const [color, setColor] = useState<string>(ANNOTATE_COLORS[0])
  const [strokes, setStrokes] = useState<readonly AnnotateStroke[]>([])
  const [draftStroke, setDraftStroke] = useState<AnnotateStroke | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const mountedRef = useRef(true)
  const dragOrigin = useRef<AnnotatePoint | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const img = new Image()
    let active = true
    img.onload = () => {
      if (!active) return
      imageRef.current = img
      const size = { width: img.naturalWidth, height: img.naturalHeight }
      setImageSize(size)
      setCrop({ x: 0, y: 0, width: size.width, height: size.height })
      setPendingCrop(null)
      setStrokes([])
      setDraftStroke(null)
      setError(null)
    }
    img.onerror = () => {
      if (!active) return
      imageRef.current = null
      setImageSize(null)
      setCrop(null)
      setError(labels.loadFailed)
    }
    img.src = src
    return () => { active = false }
  }, [src, labels.loadFailed])

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const image = imageRef.current
    if (canvas === null || image === null || crop === null) return
    const width = Math.max(1, Math.round(crop.width))
    const height = Math.max(1, Math.round(crop.height))
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height)
    ctx.save()
    ctx.translate(-crop.x, -crop.y)
    for (const stroke of strokes) drawStroke(ctx, stroke)
    if (draftStroke !== null) drawStroke(ctx, draftStroke)
    ctx.restore()
    if (pendingCrop !== null && isCropValid(pendingCrop)) {
      const localX = pendingCrop.x - crop.x
      const localY = pendingCrop.y - crop.y
      ctx.save()
      ctx.strokeStyle = '#002FA7'
      ctx.lineWidth = Math.max(2, Math.round(Math.max(width, height) / 320))
      ctx.setLineDash([6, 4])
      ctx.strokeRect(localX, localY, pendingCrop.width, pendingCrop.height)
      ctx.restore()
    }
  }, [crop, strokes, draftStroke, pendingCrop])

  useEffect(() => { redraw() }, [redraw])

  const undo = useCallback(() => {
    setStrokes(prev => prev.slice(0, -1))
  }, [])

  const reset = useCallback(() => {
    /* v8 ignore next -- Reset button is disabled while imageSize is null. */
    if (imageSize === null) return
    setCrop({ x: 0, y: 0, width: imageSize.width, height: imageSize.height })
    setPendingCrop(null)
    setStrokes([])
    setDraftStroke(null)
    setError(null)
  }, [imageSize])

  const applyCrop = useCallback((rect: AnnotateRect, size: { width: number; height: number }) => {
    setCrop(clampRect(rect, size))
    setPendingCrop(null)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        undo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [onClose, undo])

  const activeStrokeRef = useRef<AnnotateStroke | null>(null)

  const pointerToImage = (event: ReactPointerEvent<HTMLCanvasElement>, activeCrop: AnnotateRect): AnnotatePoint => {
    return toImagePoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), activeCrop)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (crop === null) return
    const point = pointerToImage(event, crop)
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragOrigin.current = point
    if (tool === 'crop') {
      setPendingCrop({ x: point.x, y: point.y, width: 0, height: 0 })
      return
    }
    const width = strokeWidthForCrop(crop)
    const next: AnnotateStroke = tool === 'pen'
      ? { kind: 'pen', color, width, points: [point] }
      : tool === 'rect'
        ? { kind: 'rect', color, width, start: point, end: point }
        : { kind: 'arrow', color, width, start: point, end: point }
    activeStrokeRef.current = next
    setDraftStroke(next)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (dragOrigin.current === null || crop === null) return
    const point = pointerToImage(event, crop)
    if (tool === 'crop') {
      setPendingCrop(normalizeRect(dragOrigin.current, point))
      return
    }
    const current = activeStrokeRef.current
    /* v8 ignore next -- activeStrokeRef is set in onPointerDown whenever tool !== 'crop'. */
    if (current === null) return
    const next: AnnotateStroke = current.kind === 'pen'
      ? { ...current, points: [...current.points, point] }
      : { ...current, end: point }
    activeStrokeRef.current = next
    setDraftStroke(next)
  }

  const finishPointer = (): void => {
    if (dragOrigin.current === null) return
    dragOrigin.current = null
    if (tool === 'crop') return
    const committed = activeStrokeRef.current
    activeStrokeRef.current = null
    /* v8 ignore next -- activeStrokeRef is set in onPointerDown whenever tool !== 'crop'. */
    if (committed !== null) {
      setStrokes(prev => [...prev, committed])
      setDraftStroke(null)
    }
  }

  const handleSave = (): void => {
    /* v8 ignore next -- Save button is disabled while crop or imageRef is absent or already saving. */
    if (saving || imageRef.current === null || crop === null) return
    const image = imageRef.current
    const output = document.createElement('canvas')
    const ok = compositeAnnotatedImage(image, crop, strokes, output)
    if (!ok) {
      setError(labels.exportFailed)
      return
    }
    setSaving(true)
    output.toBlob((blob) => {
      /* v8 ignore next -- ignores late toBlob completion after unmount/close. */
      if (!mountedRef.current) return
      setSaving(false)
      if (blob === null) {
        setError(labels.exportFailed)
        return
      }
      const nextFile = new File([blob], derivePngFileName(fileName), { type: 'image/png' })
      const rejected = onSave(nextFile)
      if (rejected !== null) {
        setError(rejected)
        return
      }
      onClose()
    }, 'image/png')
  }

  const canApplyCrop = pendingCrop !== null && isCropValid(pendingCrop)

  return (
    <Portal>
      <div className={css.backdrop} onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}>
        <div className={css.dialog} role="dialog" aria-modal="true" aria-label={labels.dialog}>
          <div className={css.toolbar}>
            <h2 className={css.title}>{labels.dialog}</h2>
            <div className={css.group}>
              <button
                type="button"
                className={css.toolButton}
                aria-pressed={tool === 'pen'}
                onClick={() => { setTool('pen') }}
              >
                {labels.pen}
              </button>
              <button
                type="button"
                className={css.toolButton}
                aria-pressed={tool === 'rect'}
                onClick={() => { setTool('rect') }}
              >
                {labels.rect}
              </button>
              <button
                type="button"
                className={css.toolButton}
                aria-pressed={tool === 'arrow'}
                onClick={() => { setTool('arrow') }}
              >
                {labels.arrow}
              </button>
              <button
                type="button"
                className={css.toolButton}
                aria-pressed={tool === 'crop'}
                onClick={() => { setTool('crop') }}
              >
                {labels.crop}
              </button>
              {canApplyCrop && imageSize !== null && (
                <button
                  type="button"
                  className={css.toolButton}
                  onClick={() => { applyCrop(pendingCrop, imageSize) }}
                >
                  {labels.applyCrop}
                </button>
              )}
            </div>
            <span className={css.divider} aria-hidden />
            <div className={css.group}>
              {ANNOTATE_COLORS.map(swatch => (
                <button
                  key={swatch}
                  type="button"
                  className={css.swatch}
                  aria-label={colorLabel(swatch, labels)}
                  aria-pressed={color === swatch}
                  onClick={() => { setColor(swatch) }}
                >
                  <span className={css.swatchDot} style={{ background: swatch }} aria-hidden />
                </button>
              ))}
            </div>
            <span className={css.divider} aria-hidden />
            <div className={css.group}>
              <button
                type="button"
                className={css.toolButton}
                disabled={strokes.length === 0}
                onClick={undo}
              >
                {labels.undo}
              </button>
              <button
                type="button"
                className={css.toolButton}
                disabled={imageSize === null}
                onClick={reset}
              >
                {labels.reset}
              </button>
            </div>
          </div>
          <div className={css.stage}>
            <canvas
              ref={canvasRef}
              className={css.canvas}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={finishPointer}
              onPointerCancel={finishPointer}
            />
          </div>
          {error !== null && (
            <div className={css.error} role="alert">{error}</div>
          )}
          <div className={css.footer}>
            <button type="button" className={css.cancelButton} disabled={saving} onClick={onClose}>
              {labels.cancel}
            </button>
            <button
              type="button"
              className={css.saveButton}
              disabled={crop === null || saving}
              onClick={handleSave}
            >
              {labels.save}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  )
}
