/**
 * Global theme DOM applier: projects the resolved ThemeSnapshot onto the
 * document — `html { color-scheme }` for native UA chrome (scrollbars, form
 * controls), `body[data-ds-dark-theme]` for the token palette, the active
 * theme's alias-token overrides as inline CSS variables on body, the content
 * font-size axis (`--dsh-content-font-size`), the code and terminal sizes
 * (`--dsh-code-font-size`, `--dsh-terminal-font-size`), the user font lists
 * (`--dsh-font-family-<role>`), `html[data-ds-theme-source]`
 * for native-chrome mirroring, and one presenter-owned
 * `meta[name="theme-color"]` for surrounding browser UI. Pure DOM writes, no
 * React involvement; the presenter only ever retracts what it wrote itself,
 * so foreign attributes, metadata, and inline styles survive.
 *
 * Interactive light/dark flips run an interruptible radial clip-path expansion
 * from the last pointer origin; flipping again mid-flight smoothly retracts
 * the wave back from its exact current radius.
 */
import type { FontRole, ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'

/** Body attribute selecting the dark base palette in the token stylesheets. */
export const DARK_ATTRIBUTE = 'data-ds-dark-theme'

/**
 * Root attribute publishing the theme source (`light`, `dark`, or `system`)
 * for host shells that mirror it into the native theme (the Electron preload
 * forwards it to `nativeTheme.themeSource`, so native chrome, renderer
 * `prefers-color-scheme` queries, and Platform login links follow the app
 * palette on every platform). `system` only when the preference is `system`;
 * a fixed preference (including registered theme ids) publishes its resolved
 * scheme.
 */
export const THEME_SOURCE_ATTRIBUTE = 'data-ds-theme-source'

/** Body variable carrying the user's content font size in px. */
export const CONTENT_FONT_SIZE_VARIABLE = '--dsh-content-font-size'

/** Body variables carrying the user's font sizes in px by role. */
const FONT_SIZE_VARIABLES = {
  text: CONTENT_FONT_SIZE_VARIABLE,
  code: '--dsh-code-font-size',
  terminal: '--dsh-terminal-font-size',
} as const satisfies Record<FontRole, string>

/** Body variables carrying the user's normalized font lists; absent selects the built-in stack. */
const FONT_FAMILY_VARIABLES = {
  text: '--dsh-font-family-text',
  code: '--dsh-font-family-code',
  terminal: '--dsh-font-family-terminal',
} as const satisfies Record<FontRole, string>

const RADIAL_EXPAND_MS = 540
const RADIAL_RETRACT_MS = 400

interface RadialWaveState {
  dir: 1 | -1
  progress: number
  cx: number
  cy: number
  maxR: number
  lastTs: number
  rafId: number
  overlay: HTMLDivElement
  ring: HTMLDivElement
  originSnapshot: ThemeSnapshot
  targetSnapshot: ThemeSnapshot
}

/** Applies theme snapshots to the document; one instance per plugin fiber. */
export class ThemePresenter {
  /** Token names this presenter wrote in the last apply (its retraction set). */
  private appliedTokens: string[] = []
  /** The single metadata node this presenter inserts and removes. */
  private readonly themeColorMeta: HTMLMetaElement
  private styleObserver: MutationObserver | undefined
  private lastSnapshot: ThemeSnapshot | undefined
  private lastPointer: { x: number; y: number } | undefined
  private radialWave: RadialWaveState | undefined
  private readonly onPointerDown = (event: PointerEvent): void => {
    this.lastPointer = { x: event.clientX, y: event.clientY }
  }

  /** Create the presenter-owned metadata node before the first snapshot arrives. */
  constructor() {
    this.themeColorMeta = document.createElement('meta')
    this.themeColorMeta.name = 'theme-color'
  }

  /** Observe stylesheet installation and replacement after theme initialization. */
  start(): void {
    if (this.styleObserver !== undefined) return
    document.addEventListener('pointerdown', this.onPointerDown, { capture: true, passive: true })
    this.styleObserver = new MutationObserver((changes) => {
      const isStyle = (node: Node): boolean => node.nodeName === 'STYLE'
      if (changes.some(change => isStyle(change.target) || change.target.parentNode?.nodeName === 'STYLE'
        || [...change.addedNodes, ...change.removedNodes].some(isStyle))) this.refreshThemeColor()
    })
    this.styleObserver.observe(document.head, { childList: true, subtree: true, characterData: true })
  }

  /**
   * Project a snapshot onto the document: set root `color-scheme` and the body
   * palette attribute from `active.colorScheme` (never the id — `system` is
   * resolved upstream), publish the font sizes and font lists, then replace the
   * previously applied token variables with `active.tokens`. When switching
   * between light and dark interactively, runs an interruptible radial wave
   * from the click origin that retracts cleanly if reversed mid-flight.
   * @param snapshot - resolved theme snapshot from ctx.theme.
   */
  apply(snapshot: ThemeSnapshot): void {
    const prev = this.lastSnapshot
    const schemeChanged = prev !== undefined && prev.active.colorScheme !== snapshot.active.colorScheme
    if (schemeChanged && this.canRunRadialWave()) {
      this.startOrReverseRadialWave(prev, snapshot)
      this.lastSnapshot = snapshot
      return
    }
    this.clearRadialWave()
    this.commitSnapshot(snapshot)
    this.lastSnapshot = snapshot
  }

  private canRunRadialWave(): boolean {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return false
    if (typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false
    return document.getElementById('root') !== null && this.lastPointer !== undefined
  }

  private startOrReverseRadialWave(origin: ThemeSnapshot, target: ThemeSnapshot): void {
    const existing = this.radialWave
    if (existing !== undefined) {
      // Mid-flight interruption: flip direction smoothly from exact current radius.
      existing.dir = existing.dir === 1 ? -1 : 1
      existing.lastTs = 0
      if (existing.dir === 1) existing.targetSnapshot = target
      else existing.originSnapshot = target
      return
    }

    const rootEl = document.getElementById('root')
    if (rootEl === null) {
      this.commitSnapshot(target)
      return
    }

    const cx = this.lastPointer?.x ?? window.innerWidth / 2
    const cy = this.lastPointer?.y ?? window.innerHeight / 2
    const maxR = Math.hypot(Math.max(cx, window.innerWidth - cx), Math.max(cy, window.innerHeight - cy))

    const overlay = document.createElement('div')
    overlay.setAttribute('data-dsh-theme-wave', '')
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9998;pointer-events:none;overflow:hidden;will-change:clip-path;'
    const bodyClone = document.createElement('div')
    const isDark = target.active.colorScheme === 'dark'
    bodyClone.style.cssText = 'width:100%;height:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);'
    if (isDark) bodyClone.setAttribute(DARK_ATTRIBUTE, '')
    const palette: Record<string, string> = isDark
      ? {
          '--dsw-alias-bg-base': 'rgb(20, 20, 19)',
          '--dsw-alias-bg-layer-1': 'rgb(27, 27, 25)',
          '--dsw-alias-bg-layer-2': 'rgb(34, 34, 32)',
          '--dsw-specific-sidebar-fill': 'rgb(16, 16, 15)',
          '--dsw-specific-input-major': 'rgb(27, 27, 25)',
          '--dsw-alias-label-primary': 'rgb(239, 236, 229)',
          '--dsw-alias-label-secondary': 'rgb(168, 165, 157)',
          '--dsw-alias-border-l1': 'rgba(244, 241, 234, 0.075)',
          '--dsw-alias-border-l2': 'rgba(244, 241, 234, 0.135)',
        }
      : {
          '--dsw-alias-bg-base': 'rgb(246, 244, 239)',
          '--dsw-alias-bg-layer-1': 'rgb(252, 251, 248)',
          '--dsw-alias-bg-layer-2': 'rgb(252, 251, 248)',
          '--dsw-specific-sidebar-fill': 'rgb(236, 232, 223)',
          '--dsw-specific-input-major': 'rgb(252, 251, 248)',
          '--dsw-alias-label-primary': 'rgb(23, 23, 21)',
          '--dsw-alias-label-secondary': 'rgb(83, 82, 76)',
          '--dsw-alias-border-l1': 'rgba(23, 23, 21, 0.075)',
          '--dsw-alias-border-l2': 'rgba(23, 23, 21, 0.13)',
        }
    for (const [k, v] of Object.entries(palette)) bodyClone.style.setProperty(k, v)
    for (const [k, v] of Object.entries(target.active.tokens)) bodyClone.style.setProperty(k, v)
    const rootClone = rootEl.cloneNode(true) as HTMLElement
    rootClone.removeAttribute('id')
    bodyClone.append(rootClone)
    overlay.append(bodyClone)

    const ring = document.createElement('div')
    ring.style.cssText = `position:fixed;z-index:9999;pointer-events:none;border-radius:50%;corner-shape:round;border:1.5px solid rgba(77,107,254,0.45);transform:translate(-50%,-50%);left:${cx}px;top:${cy}px;`

    document.body.append(overlay, ring)

    const wave: RadialWaveState = {
      dir: 1,
      progress: 0.001,
      cx,
      cy,
      maxR,
      lastTs: 0,
      rafId: 0,
      overlay,
      ring,
      originSnapshot: origin,
      targetSnapshot: target,
    }
    this.radialWave = wave

    const paint = (p: number): void => {
      const clamped = Math.max(0, Math.min(1, p))
      const eased = 1 - Math.pow(1 - clamped, 3)
      const r = eased * wave.maxR
      wave.overlay.style.clipPath = `circle(${r.toFixed(1)}px at ${wave.cx.toFixed(1)}px ${wave.cy.toFixed(1)}px)`
      wave.ring.style.width = `${(r * 2).toFixed(1)}px`
      wave.ring.style.height = `${(r * 2).toFixed(1)}px`
      wave.ring.style.opacity = String(Math.sin(clamped * Math.PI) * 0.72)
    }

    const step = (ts: number): void => {
      if (this.radialWave !== wave) return
      if (wave.lastTs === 0) wave.lastTs = ts
      const dt = Math.min(48, ts - wave.lastTs)
      wave.lastTs = ts
      const dur = wave.dir === 1 ? RADIAL_EXPAND_MS : RADIAL_RETRACT_MS
      wave.progress += (dt / dur) * wave.dir

      if (wave.progress >= 1 && wave.dir === 1) {
        this.commitSnapshot(wave.targetSnapshot)
        this.clearRadialWave()
        return
      }
      if (wave.progress <= 0 && wave.dir === -1) {
        this.commitSnapshot(wave.originSnapshot)
        this.clearRadialWave()
        return
      }
      paint(wave.progress)
      wave.rafId = window.requestAnimationFrame(step)
    }

    paint(wave.progress)
    wave.rafId = window.requestAnimationFrame(step)
  }

  private clearRadialWave(): void {
    const wave = this.radialWave
    if (wave === undefined) return
    window.cancelAnimationFrame(wave.rafId)
    wave.overlay.remove()
    wave.ring.remove()
    this.radialWave = undefined
  }

  private commitSnapshot(snapshot: ThemeSnapshot): void {
    const scheme = snapshot.active.colorScheme
    document.documentElement.style.colorScheme = scheme
    document.documentElement.setAttribute(THEME_SOURCE_ATTRIBUTE,
      snapshot.preference === 'system' ? 'system' : scheme)
    const body = document.body
    if (scheme === 'dark') body.setAttribute(DARK_ATTRIBUTE, '')
    else body.removeAttribute(DARK_ATTRIBUTE)
    for (const [role, name] of Object.entries(FONT_SIZE_VARIABLES)) {
      body.style.setProperty(name, `${snapshot.fontSizes[role as FontRole]}px`)
    }
    for (const [kind, name] of Object.entries(FONT_FAMILY_VARIABLES)) {
      const list = snapshot.fontFamilies[kind as FontRole]
      if (list === '') body.style.removeProperty(name)
      else body.style.setProperty(name, list)
    }
    for (const name of this.appliedTokens) body.style.removeProperty(name)
    this.appliedTokens = []
    for (const [name, value] of Object.entries(snapshot.active.tokens)) {
      body.style.setProperty(name, value)
      this.appliedTokens.push(name)
    }
    this.refreshThemeColor()
  }

  private refreshThemeColor(): void {
    this.themeColorMeta.content = getComputedStyle(document.body).backgroundColor
    if (!this.themeColorMeta.isConnected) document.head.append(this.themeColorMeta)
  }

  /**
   * Retract root color-scheme, the theme-source attribute, the palette
   * attribute, token variables, the font sizes, font lists, and the owned metadata node.
   */
  dispose(): void {
    this.clearRadialWave()
    document.removeEventListener('pointerdown', this.onPointerDown, { capture: true })
    this.styleObserver?.disconnect()
    this.styleObserver = undefined
    this.lastSnapshot = undefined
    this.lastPointer = undefined
    document.documentElement.style.removeProperty('color-scheme')
    document.documentElement.removeAttribute(THEME_SOURCE_ATTRIBUTE)
    const body = document.body
    body.removeAttribute(DARK_ATTRIBUTE)
    for (const name of Object.values(FONT_SIZE_VARIABLES)) body.style.removeProperty(name)
    for (const name of Object.values(FONT_FAMILY_VARIABLES)) body.style.removeProperty(name)
    for (const name of this.appliedTokens) body.style.removeProperty(name)
    this.appliedTokens = []
    this.themeColorMeta.remove()
  }
}
