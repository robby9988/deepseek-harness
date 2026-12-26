// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
import { ImageAnnotateModal } from '../src/ImageAnnotateModal.tsx'
import type { ImageAnnotateLabels } from '../src/ImageAnnotateModal.tsx'

const Portal = createDocumentPortal(document)

const LABELS: ImageAnnotateLabels = {
  dialog: 'Annotate and crop',
  pen: 'Pen',
  rect: 'Rectangle',
  arrow: 'Arrow',
  crop: 'Crop',
  applyCrop: 'Apply crop',
  colorRed: 'Red',
  colorBlue: 'Blue',
  colorAmber: 'Amber',
  undo: 'Undo',
  reset: 'Reset',
  save: 'Save',
  cancel: 'Cancel',
  loadFailed: 'Load failed',
  exportFailed: 'Export failed',
}

class FakeImage {
  static instances: FakeImage[] = []
  naturalWidth = 200
  naturalHeight = 100
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  private _src = ''
  constructor() {
    FakeImage.instances.push(this)
  }
  get src(): string { return this._src }
  set src(value: string) { this._src = value }
}

function fakeCtx() {
  return {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 0,
    lineCap: 'round',
    lineJoin: 'round',
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    strokeRect: vi.fn(),
  }
}

beforeEach(() => {
  FakeImage.instances = []
  vi.stubGlobal('Image', FakeImage)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ImageAnnotateModal', () => {
  it('supports drawing tools, colors, crop, undo, reset, and Escape / backdrop close', () => {
    const ctx = fakeCtx()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    })
    const onClose = vi.fn()
    const onSave = vi.fn(() => null)
    const view = render(<ImageAnnotateModal
      Portal={Portal}
      src="blob:shot"
      fileName="shot.jpg"
      labels={LABELS}
      onSave={onSave}
      onClose={onClose}
    />)

    const img = FakeImage.instances[0]!
    // Pointer move before load is ignored.
    const canvas = view.container.ownerDocument.body.querySelector('canvas')!
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 20, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    act(() => { img.onload?.() })
    // Color swatches.
    fireEvent.click(view.getByRole('button', { name: 'Blue' }))
    fireEvent.click(view.getByRole('button', { name: 'Amber' }))
    fireEvent.click(view.getByRole('button', { name: 'Red' }))

    // Pen stroke.
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 30, clientY: 40, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 50, clientY: 45, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    // Rectangle stroke.
    fireEvent.click(view.getByRole('button', { name: 'Rectangle' }))
    fireEvent.pointerDown(canvas, { clientX: 20, clientY: 20, pointerId: 2 })
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 60, pointerId: 2 })
    fireEvent.pointerUp(canvas, { pointerId: 2 })

    // Arrow stroke.
    fireEvent.click(view.getByRole('button', { name: 'Arrow' }))
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 80, pointerId: 3 })
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 80, pointerId: 3 })
    fireEvent.pointerUp(canvas, { pointerId: 3 })

    // Crop selection & apply.
    fireEvent.click(view.getByRole('button', { name: 'Crop' }))
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 4 })
    fireEvent.pointerMove(canvas, { clientX: 110, clientY: 70, pointerId: 4 })
    fireEvent.pointerUp(canvas, { pointerId: 4 })
    fireEvent.click(view.getByRole('button', { name: 'Apply crop' }))

    // Undo button, Ctrl+Z, Meta+Z, and ignored key.
    fireEvent.click(view.getByRole('button', { name: 'Undo' }))
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'z', metaKey: true })
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })

    // Switch back to Pen tool after Rectangle/Arrow/Crop.
    fireEvent.click(view.getByRole('button', { name: 'Pen' }))
    expect(view.getByRole('button', { name: 'Pen' }).getAttribute('aria-pressed')).toBe('true')

    // Reset restores full image and clears strokes.
    fireEvent.click(view.getByRole('button', { name: 'Reset' }))

    // Inner click does not close; backdrop click and Escape do.
    fireEvent.click(view.getByRole('dialog'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('dialog').parentElement!)
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('saves exported PNG and keeps the modal open with inline error on failure or load error', () => {
    const ctx = fakeCtx()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
    const onClose = vi.fn()
    const onSave = vi.fn(() => null as string | null)
    const view = render(<ImageAnnotateModal
      Portal={Portal}
      src="blob:shot"
      fileName="shot.jpg"
      labels={LABELS}
      onSave={onSave}
      onClose={onClose}
    />)

    const img = FakeImage.instances[0]!
    act(() => { img.onload?.() })

    // Export null blob failure.
    toBlob.mockImplementationOnce((cb) => { cb(null) })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    expect(view.getByRole('alert').textContent).toBe('Export failed')
    expect(onClose).not.toHaveBeenCalled()

    // Rejection from onSave keeps dialog open with inline message.
    toBlob.mockImplementationOnce((cb) => { cb(new Blob([Uint8Array.of(1, 2)], { type: 'image/png' })) })
    onSave.mockReturnValueOnce('too big')
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    expect(view.getByRole('alert').textContent).toBe('too big')
    expect(onClose).not.toHaveBeenCalled()

    // Successful save calls onSave with PNG file and closes.
    toBlob.mockImplementationOnce((cb) => { cb(new Blob([Uint8Array.of(1, 2, 3)], { type: 'image/png' })) })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'shot.png', type: 'image/png' }))
    expect(onClose).toHaveBeenCalledOnce()

    // Image load error surfaces localized error.
    act(() => { img.onerror?.() })
    expect(view.getByRole('alert').textContent).toBe('Load failed')

    // Null 2D context on export fails safely.
    const view2 = render(<ImageAnnotateModal
      Portal={Portal}
      src="blob:shot2"
      fileName="shot2.png"
      labels={LABELS}
      onSave={onSave}
      onClose={onClose}
    />)
    const img2 = FakeImage.instances[1]!
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    act(() => { img2.onload?.() })
    fireEvent.click(view2.getAllByRole('button', { name: 'Save' })[1]!)
    expect(view2.getAllByRole('alert')[1]?.textContent).toBe('Export failed')

    // Unmount before image load/error resolves ignores stale callbacks.
    const view3 = render(<ImageAnnotateModal
      Portal={Portal}
      src="blob:stale"
      fileName="stale.png"
      labels={LABELS}
      onSave={onSave}
      onClose={onClose}
    />)
    const staleImg = FakeImage.instances[2]!
    view3.unmount()
    act(() => {
      staleImg.onload?.()
      staleImg.onerror?.()
    })
  })
})
