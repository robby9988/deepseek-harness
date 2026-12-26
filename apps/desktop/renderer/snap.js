(() => {
  const api = window.dshDesktopSnap
  if (!api) return

  const canvas = document.getElementById('snap-canvas')
  const ctx = canvas.getContext('2d')
  const selectHint = document.getElementById('select-hint')
  const toolbar = document.getElementById('toolbar')
  const noteBar = document.getElementById('note-bar')
  const voicePreview = document.getElementById('voice-preview')
  const voicePartialEl = document.getElementById('voice-partial')
  const voiceHintEl = document.getElementById('voice-hint')
  const noteInput = document.getElementById('note-input')
  const undoBtn = document.getElementById('btn-undo')
  const resetBtn = document.getElementById('btn-reset')
  const cancelBtn = document.getElementById('btn-cancel')
  const draftBtn = document.getElementById('btn-draft')
  const sendBtn = document.getElementById('btn-send')
  const toolBtns = Array.from(document.querySelectorAll('.tool-btn[data-tool]'))
  const colorBtns = Array.from(document.querySelectorAll('.color-btn[data-color]'))

  let img = null
  let dpr = 1
  let viewW = window.innerWidth
  let viewH = window.innerHeight
  let phase = 'select'
  let selection = null
  let dragStart = null
  let activeStroke = null
  let strokes = []
  let tool = 'pen'
  let color = '#E62E2D'
  let accentColor = '#002FA7'
  let partialText = ''
  let voiceRecording = false
  let lastFinalText = ''
  let copy = {}
  let annotatingSent = false
  let submitted = false

  function applyCopy() {
    selectHint.textContent = copy.hint || ''
    toolBtns.forEach((btn) => { btn.textContent = copy[btn.dataset.tool] || '' })
    undoBtn.textContent = copy.undo || ''
    resetBtn.textContent = copy.reset || ''
    noteInput.placeholder = copy.notePlaceholder || ''
    voiceHintEl.textContent = copy.tabAdopt || ''
    cancelBtn.textContent = copy.cancel || ''
    draftBtn.textContent = copy.draft || ''
    sendBtn.textContent = copy.send || ''
  }

  function syncToolButtons() {
    toolBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.tool === tool))
    })
    colorBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.color === color))
    })
  }

  function normalizeRect(a, b) {
    const x = Math.min(a.x, b.x)
    const y = Math.min(a.y, b.y)
    return { x, y, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) }
  }

  function clampPointToSelection(pt) {
    if (!selection) return pt
    return {
      x: Math.max(selection.x, Math.min(selection.x + selection.width, pt.x)),
      y: Math.max(selection.y, Math.min(selection.y + selection.height, pt.y)),
    }
  }

  function drawStroke(targetCtx, stroke, offsetX, offsetY, scaleX, scaleY) {
    targetCtx.save()
    targetCtx.strokeStyle = stroke.color
    targetCtx.fillStyle = stroke.color
    targetCtx.lineWidth = 3 * ((scaleX + scaleY) / 2)
    targetCtx.lineCap = 'round'
    targetCtx.lineJoin = 'round'
    if (stroke.kind === 'pen') {
      if (stroke.points.length < 2) {
        const p = stroke.points[0]
        if (p) {
          targetCtx.beginPath()
          targetCtx.arc((p.x - offsetX) * scaleX, (p.y - offsetY) * scaleY, 1.5 * scaleX, 0, Math.PI * 2)
          targetCtx.fill()
        }
      } else {
        targetCtx.beginPath()
        targetCtx.moveTo((stroke.points[0].x - offsetX) * scaleX, (stroke.points[0].y - offsetY) * scaleY)
        for (let i = 1; i < stroke.points.length; i += 1) {
          targetCtx.lineTo((stroke.points[i].x - offsetX) * scaleX, (stroke.points[i].y - offsetY) * scaleY)
        }
        targetCtx.stroke()
      }
    } else if (stroke.kind === 'rect') {
      const r = normalizeRect(stroke.start, stroke.end)
      targetCtx.strokeRect((r.x - offsetX) * scaleX, (r.y - offsetY) * scaleY, r.width * scaleX, r.height * scaleY)
    } else if (stroke.kind === 'arrow') {
      const sx = (stroke.start.x - offsetX) * scaleX
      const sy = (stroke.start.y - offsetY) * scaleY
      const ex = (stroke.end.x - offsetX) * scaleX
      const ey = (stroke.end.y - offsetY) * scaleY
      const head = 12 * ((scaleX + scaleY) / 2)
      const angle = Math.atan2(ey - sy, ex - sx)
      targetCtx.beginPath()
      targetCtx.moveTo(sx, sy)
      targetCtx.lineTo(ex, ey)
      targetCtx.stroke()
      targetCtx.beginPath()
      targetCtx.moveTo(ex, ey)
      targetCtx.lineTo(ex - head * Math.cos(angle - Math.PI / 6), ey - head * Math.sin(angle - Math.PI / 6))
      targetCtx.lineTo(ex - head * Math.cos(angle + Math.PI / 6), ey - head * Math.sin(angle + Math.PI / 6))
      targetCtx.closePath()
      targetCtx.fill()
    }
    targetCtx.restore()
  }

  function render() {
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, viewW, viewH)
    if (img) {
      ctx.drawImage(img, 0, 0, viewW, viewH)
    }
    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)'
    ctx.fillRect(0, 0, viewW, viewH)
    if (selection && selection.width > 0 && selection.height > 0 && img) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(selection.x, selection.y, selection.width, selection.height)
      ctx.clip()
      ctx.drawImage(img, 0, 0, viewW, viewH)
      for (const stroke of strokes) drawStroke(ctx, stroke, 0, 0, 1, 1)
      if (activeStroke) drawStroke(ctx, activeStroke, 0, 0, 1, 1)
      ctx.restore()
      ctx.strokeStyle = accentColor
      ctx.lineWidth = 2
      ctx.strokeRect(selection.x, selection.y, selection.width, selection.height)
    }
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value))
  }

  function positionOverlays() {
    if (!selection || phase !== 'annotate') {
      toolbar.hidden = true
      noteBar.hidden = true
      return
    }
    toolbar.hidden = false
    noteBar.hidden = false
    const tbRect = toolbar.getBoundingClientRect()
    const nbRect = noteBar.getBoundingClientRect()
    const pad = 8
    const tbLeft = clamp(selection.x + selection.width - tbRect.width, pad, viewW - tbRect.width - pad)
    const tbTopAbove = selection.y - tbRect.height - pad
    const tbTop = tbTopAbove >= pad ? tbTopAbove : clamp(selection.y + pad, pad, viewH - tbRect.height - pad)
    toolbar.style.left = `${Math.round(tbLeft)}px`
    toolbar.style.top = `${Math.round(tbTop)}px`

    const nbLeft = clamp(selection.x, pad, viewW - nbRect.width - pad)
    const nbTopBelow = selection.y + selection.height + pad
    const nbTop = nbTopBelow + nbRect.height <= viewH - pad
      ? nbTopBelow
      : clamp(selection.y + selection.height - nbRect.height - pad, pad, viewH - nbRect.height - pad)
    noteBar.style.left = `${Math.round(nbLeft)}px`
    noteBar.style.top = `${Math.round(nbTop)}px`
  }

  function enterAnnotate() {
    phase = 'annotate'
    selectHint.hidden = true
    document.body.style.cursor = 'crosshair'
    positionOverlays()
    noteInput.focus()
    if (!annotatingSent) {
      annotatingSent = true
      api.notifyAnnotating()
    }
    render()
  }

  function formatFileName(date) {
    const p = (n) => String(n).padStart(2, '0')
    return `snap-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.png`
  }

  function updateVoicePreview() {
    const text = partialText.trim()
    voicePreview.hidden = !voiceRecording && !text
    voicePartialEl.textContent = text
    voiceHintEl.hidden = !text
  }

  function adoptPartialText() {
    const text = partialText.trim()
    if (!text) return
    const current = noteInput.value
    noteInput.value = current ? `${current} ${text}` : text
    partialText = ''
    updateVoicePreview()
  }

  function confirm(submit) {
    if (submitted || !selection || !img) return
    submitted = true
    const scaleX = img.naturalWidth / viewW
    const scaleY = img.naturalHeight / viewH
    const outW = Math.max(1, Math.round(selection.width * scaleX))
    const outH = Math.max(1, Math.round(selection.height * scaleY))
    const offscreen = document.createElement('canvas')
    offscreen.width = outW
    offscreen.height = outH
    const octx = offscreen.getContext('2d')
    octx.drawImage(
      img,
      Math.round(selection.x * scaleX),
      Math.round(selection.y * scaleY),
      outW,
      outH,
      0,
      0,
      outW,
      outH,
    )
    for (const stroke of strokes) {
      drawStroke(octx, stroke, selection.x, selection.y, scaleX, scaleY)
    }
    offscreen.toBlob((blob) => {
      if (!blob) {
        submitted = false
        return
      }
      void blob.arrayBuffer().then((buffer) => {
        api.submit({
          pngBytes: new Uint8Array(buffer),
          fileName: formatFileName(new Date()),
          note: noteInput.value.trim(),
          submit,
        })
      })
    }, 'image/png')
  }

  toolBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      tool = btn.dataset.tool || 'pen'
      syncToolButtons()
    })
  })
  colorBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      color = btn.dataset.color || '#E62E2D'
      syncToolButtons()
    })
  })
  undoBtn.addEventListener('click', () => {
    strokes.pop()
    render()
  })
  resetBtn.addEventListener('click', () => {
    strokes = []
    activeStroke = null
    selection = null
    phase = 'select'
    selectHint.hidden = false
    positionOverlays()
    render()
  })
  cancelBtn.addEventListener('click', () => { api.cancel() })
  draftBtn.addEventListener('click', () => { confirm(false) })
  sendBtn.addEventListener('click', () => { confirm(true) })

  noteInput.addEventListener('input', () => {
    if (partialText) {
      partialText = ''
      updateVoicePreview()
    }
  })

  noteInput.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && partialText.trim()) {
      event.preventDefault()
      adoptPartialText()
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      confirm(true)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      confirm(false)
    }
  })

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    const pt = { x: event.clientX, y: event.clientY }
    if (phase === 'select') {
      dragStart = pt
      selection = { x: pt.x, y: pt.y, width: 0, height: 0 }
      canvas.setPointerCapture(event.pointerId)
    } else if (phase === 'annotate' && selection) {
      const clamped = clampPointToSelection(pt)
      activeStroke = tool === 'pen'
        ? { kind: 'pen', color, points: [clamped] }
        : { kind: tool, color, start: clamped, end: clamped }
      canvas.setPointerCapture(event.pointerId)
    }
    render()
  })

  canvas.addEventListener('pointermove', (event) => {
    const pt = {
      x: Math.max(0, Math.min(viewW, event.clientX)),
      y: Math.max(0, Math.min(viewH, event.clientY)),
    }
    if (phase === 'select' && dragStart) {
      selection = normalizeRect(dragStart, pt)
      render()
    } else if (phase === 'annotate' && activeStroke) {
      const clamped = clampPointToSelection(pt)
      if (activeStroke.kind === 'pen') activeStroke.points.push(clamped)
      else activeStroke.end = clamped
      render()
    }
  })

  canvas.addEventListener('pointerup', (event) => {
    if (phase === 'select' && dragStart) {
      dragStart = null
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
      if (selection && selection.width >= 8 && selection.height >= 8) {
        enterAnnotate()
      } else {
        selection = null
        render()
      }
    } else if (phase === 'annotate' && activeStroke) {
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
      strokes.push(activeStroke)
      activeStroke = null
      render()
    }
  })

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      api.cancel()
      return
    }
    if ((event.key === 'f' || event.key === 'F') && phase === 'select') {
      event.preventDefault()
      selection = { x: 0, y: 0, width: viewW, height: viewH }
      enterAnnotate()
      return
    }
    if ((event.key === 'z' || event.key === 'Z') && (event.ctrlKey || event.metaKey) && phase === 'annotate') {
      if (document.activeElement !== noteInput) {
        event.preventDefault()
        strokes.pop()
        render()
      }
    }
  })

  const unsubscribeTranscript = api.onTranscript((payload) => {
    if (!payload) return
    voiceRecording = Boolean(payload.recording)
    partialText = typeof payload.partialText === 'string' ? payload.partialText : ''
    if (typeof payload.finalText === 'string' && payload.finalText.trim() && payload.finalText !== lastFinalText) {
      lastFinalText = payload.finalText
      const added = payload.finalText.trim()
      const current = noteInput.value
      noteInput.value = current ? `${current} ${added}` : added
    }
    updateVoicePreview()
    positionOverlays()
  })

  window.addEventListener('pagehide', () => { unsubscribeTranscript() }, { once: true })

  void api.getInit().then((init) => {
    if (!init) return
    copy = init.labels || {}
    applyCopy()
    document.body.dataset.theme = init.theme === 'dark' ? 'dark' : 'light'
    accentColor = init.theme === 'dark' ? '#E62E2D' : '#002FA7'
    color = init.theme === 'dark' ? '#E62E2D' : '#002FA7'
    syncToolButtons()
    viewW = window.innerWidth || init.displayWidth
    viewH = window.innerHeight || init.displayHeight
    dpr = window.devicePixelRatio || init.scaleFactor || 1
    canvas.width = Math.round(viewW * dpr)
    canvas.height = Math.round(viewH * dpr)
    const image = new Image()
    image.onload = () => {
      img = image
      render()
    }
    image.src = init.imageDataUrl
  })
})()
