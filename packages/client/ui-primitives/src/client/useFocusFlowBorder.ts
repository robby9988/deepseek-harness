/**
 * Reactive focus-flow border: a container marks itself while focus is inside it
 * and while its border marquee should be sweeping, without re-rendering React.
 */
import { useEffect } from 'react'
import type { RefObject } from 'react'

/** Calibrated duration and burst limits for the reactive focus-flow border marquee. */
export const FOCUS_FLOW_TIMING = Object.freeze({
  /** Brief ignition sweep when a container gains focus. */
  focusHoldMs: 950,
  /** Idle decay after the most recent keyboard input while focused. */
  keyHoldMs: 950,
  /** Idle decay after the most recent pointer move inside the focused container. */
  pointerHoldMs: 850,
  /** Maximum uninterrupted pointer-only sweep before cooling down. */
  pointerBurstMaxMs: 2200,
  /** Rest period after a pointer-only burst cap before pointer motion can re-arm. */
  pointerCooldownMs: 500,
  /** Minimum pointer travel in CSS px before a move counts as intentional. */
  pointerMinDeltaPx: 8,
})

/**
 * Whether the platform asks for reduced motion.
 * @returns `true` when the reduce preference is active; `false` when it is not, or when the query API is missing.
 */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Drive the reactive focus-flow border on one container: focus, keyboard input
 * and pointer motion each mark the element directly, so no React state changes.
 * @param ref - the container element that owns the border.
 * @param enabled - whether the border may react; `false` clears the marks a previous run left.
 */
export function useFocusFlowBorder(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    const element = ref.current
    if (element === null || !enabled) return

    let focused = false
    let decay: ReturnType<typeof setTimeout> | undefined
    let frame: number | undefined
    // lastY is only read once lastX holds an accepted coordinate.
    let lastX: number | null = null
    let lastY = 0
    let pendingX = 0
    let pendingY = 0
    let pointerBurstStart: number | null = null
    let pointerCooldownUntil = 0

    const stopFlow = (): void => {
      if (decay !== undefined) {
        clearTimeout(decay)
        decay = undefined
      }
      element.removeAttribute('data-focus-flow')
    }

    const resetPointer = (): void => {
      pointerBurstStart = null
      pointerCooldownUntil = 0
      lastX = null
    }

    const ignite = (holdMs: number): void => {
      if (prefersReducedMotion()) return
      element.setAttribute('data-focus-flow', 'active')
      if (decay !== undefined) clearTimeout(decay)
      decay = setTimeout(() => {
        decay = undefined
        pointerBurstStart = null
        element.removeAttribute('data-focus-flow')
      }, holdMs)
    }

    const onFocusIn = (): void => {
      const entering = !focused
      focused = true
      element.setAttribute('data-focus-within', 'true')
      if (!entering) return
      resetPointer()
      ignite(FOCUS_FLOW_TIMING.focusHoldMs)
    }

    const onFocusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && element.contains(event.relatedTarget)) return
      focused = false
      stopFlow()
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
        frame = undefined
      }
      resetPointer()
      element.removeAttribute('data-focus-within')
    }

    const onKey = (): void => {
      if (!focused) return
      resetPointer()
      ignite(FOCUS_FLOW_TIMING.keyHoldMs)
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (!focused || event.pointerType === 'touch') return
      if (prefersReducedMotion()) return
      if (lastX !== null
        && Math.hypot(event.clientX - lastX, event.clientY - lastY) < FOCUS_FLOW_TIMING.pointerMinDeltaPx) return
      lastX = event.clientX
      lastY = event.clientY
      const now = performance.now()
      if (now < pointerCooldownUntil) return
      if (pointerBurstStart === null) pointerBurstStart = now
      if (now - pointerBurstStart >= FOCUS_FLOW_TIMING.pointerBurstMaxMs) {
        stopFlow()
        pointerCooldownUntil = now + FOCUS_FLOW_TIMING.pointerCooldownMs
        pointerBurstStart = null
        return
      }
      pendingX = event.clientX
      pendingY = event.clientY
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined
          const rect = element.getBoundingClientRect()
          const centerX = rect.left + rect.width / 2
          const centerY = rect.top + rect.height / 2
          const deg = Math.round(((Math.atan2(pendingY - centerY, pendingX - centerX) * 180) / Math.PI + 90 + 360) % 360)
          element.style.setProperty('--dsh-flow-origin', `${deg}deg`)
        })
      }
      ignite(FOCUS_FLOW_TIMING.pointerHoldMs)
    }

    const active = document.activeElement
    if (active !== null && element.contains(active)) {
      focused = true
      element.setAttribute('data-focus-within', 'true')
    }

    element.addEventListener('focusin', onFocusIn)
    element.addEventListener('focusout', onFocusOut)
    element.addEventListener('keydown', onKey)
    element.addEventListener('input', onKey)
    element.addEventListener('pointermove', onPointerMove, { passive: true })

    return () => {
      element.removeEventListener('focusin', onFocusIn)
      element.removeEventListener('focusout', onFocusOut)
      element.removeEventListener('keydown', onKey)
      element.removeEventListener('input', onKey)
      element.removeEventListener('pointermove', onPointerMove)
      stopFlow()
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
        frame = undefined
      }
      element.removeAttribute('data-focus-within')
      element.style.removeProperty('--dsh-flow-origin')
    }
  }, [ref, enabled])
}
