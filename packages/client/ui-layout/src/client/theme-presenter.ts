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
 * Pointer-initiated light/dark changes use browser-owned view snapshots.
 * Interruptions apply the latest theme immediately; reduced motion and browsers
 * without View Transitions use the same immediate presentation.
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

interface ThemeTransition {
  readonly view: ViewTransition
  readonly style: HTMLStyleElement
  animation?: Animation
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
  private transition: ThemeTransition | undefined
  private revision = 0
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
   * Project the resolved palette, typography and browser metadata. Pointer-driven
   * scheme changes animate browser snapshots without cloning live application DOM.
   * @param snapshot - resolved theme snapshot from ctx.theme.
   */
  apply(snapshot: ThemeSnapshot): void {
    const previous = this.lastSnapshot
    this.lastSnapshot = snapshot
    const revision = ++this.revision
    const interrupted = this.transition !== undefined
    const origin = this.lastPointer
    this.clearTransition()
    if (!interrupted && previous !== undefined && previous.active.colorScheme !== snapshot.active.colorScheme
      && origin !== undefined && this.canAnimateTheme()) {
      this.startTransition(snapshot, revision, origin)
    } else this.commitSnapshot(snapshot)
  }

  private canAnimateTheme(): boolean {
    return typeof document.startViewTransition === 'function'
      && typeof document.documentElement.animate === 'function'
      && !(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  private startTransition(snapshot: ThemeSnapshot, revision: number, origin: { x: number; y: number }): void {
    const { x, y } = origin
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
    const style = document.createElement('style')
    style.textContent = '::view-transition{pointer-events:none}'
      + '::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}'
      + '::view-transition-old(root){z-index:1}::view-transition-new(root){z-index:2}'
    document.head.append(style)
    let view: ViewTransition
    try {
      view = document.startViewTransition(() => {
        if (this.revision === revision) this.commitSnapshot(snapshot)
      })
    } catch (_error: unknown) {
      // Snapshot capture is optional; unavailable capture never delays theme presentation.
      style.remove()
      this.commitSnapshot(snapshot)
      return
    }
    const transition: ThemeTransition = { view, style }
    this.transition = transition
    const finish = (): void => {
      if (this.transition === transition) this.transition = undefined
      transition.animation?.cancel()
      style.remove()
    }
    void view.finished.then(finish, finish)
    void view.ready.then(() => {
      if (this.transition !== transition) return
      transition.animation = document.documentElement.animate([
        { clipPath: `circle(0px at ${String(x)}px ${String(y)}px)` },
        { clipPath: `circle(${String(radius)}px at ${String(x)}px ${String(y)}px)` },
      ], { duration: RADIAL_EXPAND_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', pseudoElement: '::view-transition-new(root)' })
    }).catch(() => {
      if (this.transition !== transition) return
      this.clearTransition()
      if (this.revision === revision) this.commitSnapshot(snapshot)
    })
  }

  private clearTransition(): void {
    const transition = this.transition
    if (transition === undefined) return
    this.transition = undefined
    transition.animation?.cancel()
    transition.view.skipTransition()
    transition.style.remove()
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
    this.revision++
    this.clearTransition()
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
