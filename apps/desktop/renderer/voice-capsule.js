/** Main-owned copy and live state for the non-focus-stealing floating voice capsule. */
(() => {
  const api = window.dshDesktopVoiceCapsule
  if (!api) return

  const phaseEl = document.getElementById('phase-label')
  const partialEl = document.getElementById('partial-text')
  const stopBtn = document.getElementById('btn-stop')
  const sendBtn = document.getElementById('btn-send')
  const cancelBtn = document.getElementById('btn-cancel')
  const bars = Array.from(document.querySelectorAll('.bar'))
  const barMultipliers = [0.55, 0.9, 1.0, 0.8, 0.5]

  function render(state) {
    if (!state || !state.labels) return
    const copy = state.labels
    document.body.dataset.theme = state.theme === 'dark' ? 'dark' : 'light'
    document.body.dataset.phase = state.phase
    if (phaseEl) phaseEl.textContent = copy[state.phase] || copy.recording || ''
    if (partialEl) {
      const text = (state.partialText || state.message || '').trim()
      partialEl.textContent = text || (state.phase === 'recording' ? (copy.placeholder || '') : '')
    }
    if (stopBtn) stopBtn.textContent = copy.stop || ''
    if (sendBtn) sendBtn.textContent = copy.send || ''
    if (cancelBtn) cancelBtn.textContent = copy.cancel || ''
    const clamped = Math.max(0, Math.min(1, Number(state.level) || 0))
    const active = state.phase === 'recording' ? clamped : state.phase === 'transcribing' ? 0.28 : 0.08
    bars.forEach((bar, index) => {
      const height = Math.round(4 + active * 14 * barMultipliers[index % barMultipliers.length])
      bar.style.height = `${height}px`
    })
  }

  stopBtn?.addEventListener('click', () => { api.sendAction('stop') })
  sendBtn?.addEventListener('click', () => { api.sendAction('send') })
  cancelBtn?.addEventListener('click', () => { api.sendAction('cancel') })

  void api.getState().then(render)
  const unsubscribe = api.subscribe(render)
  window.addEventListener('pagehide', () => { unsubscribe() }, { once: true })
})()
