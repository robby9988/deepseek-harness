/**
 * Framework-free Two-Stage Optical Ignition boot page and failure report.
 * Stage 1 (0–920ms): Official DeepSeek Whale sonar aperture & waveguide sweep.
 * Stage 2 (>920ms cold-boot fallback): Machined Swiss diagnostics plate with a
 * live 60fps phase-lock oscilloscope and real Cordis plugin hydration telemetry.
 * Remains framework-free because React arrives only with the UI renderer.
 * @module @deepseek-ai/dsh-client-web/src/boot-page
 */
import type { LoaderEntryState } from './loader-status.ts'
import css from './boot-page.module.css'

const SVG_NS = 'http://www.w3.org/2000/svg'
const COLD_BOOT_FALLBACK_MS = 920
const REVEAL_CLEANUP_MS = 960

/** Official DeepSeek Whale path (FishLogo.tsx, viewBox 0 0 23.16 17.04, #4D6BFE). */
const WHALE_PATH = 'M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z'

function div(className: string | undefined, text?: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className ?? ''
  if (text !== undefined) el.textContent = text
  return el
}

function createWhaleSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', '46')
  svg.setAttribute('height', '33.84')
  svg.setAttribute('viewBox', '0 0 23.16 17.04')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', css.whale ?? '')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', WHALE_PATH)
  path.setAttribute('fill', '#4D6BFE')
  svg.append(path)
  return svg
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Kernel-owned two-stage boot curtain mounted below the application's root element. */
export class BootPage {
  private readonly root: HTMLDivElement
  private readonly stage1: HTMLDivElement
  private readonly stage2: HTMLDivElement
  private readonly spinner: HTMLDivElement
  private readonly caption: HTMLDivElement
  private readonly masterFill: HTMLDivElement
  private readonly chronometer: HTMLDivElement
  private readonly matrix: HTMLDivElement
  private readonly statusFoot: HTMLDivElement
  private readonly scopeCanvas: HTMLCanvasElement
  private readonly states = new Map<string, LoaderEntryState>()
  private readonly active = new Set<string>()
  private total = 0
  private progress = 0
  private smoothProgress = 0
  private failure: string | undefined
  private readonly startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  private stage2Timer: ReturnType<typeof setTimeout> | undefined
  private disposeTimer: ReturnType<typeof setTimeout> | undefined
  private rafId: number | undefined
  private disposed = false

  /**
   * Build and attach the two-stage boot page.
   * @param container - Application mount point.
   */
  constructor(private readonly container: HTMLElement) {
    this.root = div(css.boot)
    this.root.dataset.dshBoot = ''
    this.root.dataset.stage = '1'

    // Stage 1: Official Whale Sonar Aperture + Laser Waveguide
    this.stage1 = div(css.stage1)
    const aperture = div(css.aperture)
    aperture.append(div(css.ring), div(css.ring2), createWhaleSvg())
    this.spinner = div(css.waveguide)
    this.spinner.dataset.dshBootSpinner = ''
    this.caption = div(css.caption, 'DEEPSEEK HARNESS · Loading plugins…')
    this.stage1.append(aperture, this.spinner, this.caption)

    // Stage 2: Cold-Boot Diagnostics Fallback Plate (auto-revealed if boot > 920ms)
    this.stage2 = div(css.stage2)
    const stage2Inner = document.createElement('div')
    const plate = div(css.plate)
    const masterRail = div(css.masterRail)
    this.masterFill = div(css.masterFill)
    masterRail.append(this.masterFill)

    const plateHead = div(css.plateHead)
    plateHead.append(div(css.plateTitle, '冷启动子系统挂载诊断'))
    this.chronometer = div(css.chronometer, '0.00s')
    plateHead.append(this.chronometer)

    const scopeWrap = div(css.scopeWrap)
    scopeWrap.append(div(css.scopeTag, 'PHASE-LOCK SIGNAL CALIBRATION'))
    this.scopeCanvas = document.createElement('canvas')
    this.scopeCanvas.className = css.scopeCanvas ?? ''
    scopeWrap.append(this.scopeCanvas)

    this.matrix = div(css.matrix)
    this.statusFoot = div(css.plateFoot, '正在并行挂载 Cordis 插件与客户端运行时…')

    plate.append(masterRail, plateHead, scopeWrap, this.matrix, this.statusFoot)
    stage2Inner.append(plate)
    this.stage2.append(stage2Inner)

    this.root.append(this.stage1, this.stage2)
    container.append(this.root)
    this.updateProgress()
    this.scheduleStage2()
  }

  /**
   * Set the number of loader entries represented by the progress rail.
   * @param total - Complete boot roster size.
   */
  setTotal(total: number): void {
    this.total = total
    this.updateProgress()
  }

  /**
   * Project one loader entry's fiber state.
   * @param id - Loader entry name.
   * @param state - Projected fiber state.
   */
  setState(id: string, state: LoaderEntryState): void {
    this.states.set(id, state)
    if (state === 'active') this.active.add(id)
    this.updateProgress()
    this.render()
  }

  /**
   * Display the boot failure report (forces Stage 2 visibility immediately).
   * @param message - Failure report text.
   */
  fail(message: string): void {
    this.failure = message
    this.root.dataset.stage = '2'
    this.render()
  }

  /** Restore the boot page after the carrier has released a failed application mount. */
  restore(): void {
    this.disposed = false
    delete this.root.dataset.done
    delete this.root.dataset.revealing
    if (this.root.parentElement !== this.container) this.container.replaceChildren(this.root)
  }

  /** Detach the page with a laser-edge curtain lift when the UI renderer mounts. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopLoops()
    const hasLayout = typeof this.root.getBoundingClientRect === 'function' && this.root.getBoundingClientRect().height > 0
    if (!hasLayout || prefersReducedMotion() || typeof requestAnimationFrame === 'undefined' || !this.root.isConnected) {
      this.root.remove()
      return
    }
    this.progress = 1
    this.masterFill.style.transform = 'scaleX(1)'
    this.root.dataset.revealing = 'true'
    requestAnimationFrame(() => {
      this.root.dataset.done = 'true'
    })
    this.disposeTimer = setTimeout(() => {
      this.root.remove()
    }, REVEAL_CLEANUP_MS)
  }

  private scheduleStage2(): void {
    this.stage2Timer = setTimeout(() => {
      if (this.disposed) return
      this.root.dataset.stage = '2'
      this.render()
      this.startOscilloscope()
    }, COLD_BOOT_FALLBACK_MS)
  }

  private stopLoops(): void {
    if (this.stage2Timer !== undefined) {
      clearTimeout(this.stage2Timer)
      this.stage2Timer = undefined
    }
    if (this.disposeTimer !== undefined) {
      clearTimeout(this.disposeTimer)
      this.disposeTimer = undefined
    }
    if (this.rafId !== undefined && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId)
      this.rafId = undefined
    }
  }

  private startOscilloscope(): void {
    if (prefersReducedMotion() || typeof requestAnimationFrame === 'undefined') return
    const ctx = this.scopeCanvas.getContext('2d')
    if (ctx === null) return

    const draw = (now: number): void => {
      if (this.disposed) return
      const elapsed = Math.max(0, (now - this.startedAt) / 1000)
      this.chronometer.textContent = `${elapsed.toFixed(2)}s`

      const rect = this.scopeCanvas.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const targetW = Math.round(rect.width * dpr)
        const targetH = Math.round(rect.height * dpr)
        if (this.scopeCanvas.width !== targetW || this.scopeCanvas.height !== targetH) {
          this.scopeCanvas.width = targetW
          this.scopeCanvas.height = targetH
        }
        const w = rect.width
        const h = rect.height
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, w, h)

        const isDark = document.body.hasAttribute('data-ds-dark-theme')
        this.smoothProgress += (this.progress - this.smoothProgress) * 0.08
        const noise = Math.max(0.06, 1 - this.smoothProgress * 0.92)
        const primary = this.progress >= 0.99 ? '#4FD18B' : (isDark ? '#FF5C61' : '#4D6BFE')

        ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.07)' : 'rgba(20,24,38,0.08)'
        ctx.lineWidth = 0.5
        ctx.beginPath()
        ctx.moveTo(0, h / 2)
        ctx.lineTo(w, h / 2)
        ctx.stroke()

        const t = now * 0.0052
        ctx.beginPath()
        for (let x = 0; x <= w; x += 2) {
          const env = Math.sin((x / w) * Math.PI)
          const y = h / 2 + (Math.sin(x * 0.044 - t * 2.1) * 0.7 + Math.sin(x * 0.11 + t * 3.1) * 0.3) * (h * 0.36 * noise) * env
          if (x === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = primary
        ctx.lineWidth = 1.6
        ctx.shadowColor = primary
        ctx.shadowBlur = 10
        ctx.stroke()
        ctx.shadowBlur = 0
      }
      this.rafId = requestAnimationFrame(draw)
    }
    this.rafId = requestAnimationFrame(draw)
  }

  /** Redraw live plugin hydration rows or failure report inside Stage 2 plate. */
  private render(): void {
    const failed = [...this.states].filter(([, state]) => state === 'failed').map(([id]) => id)
    if (this.failure !== undefined || failed.length > 0) {
      this.caption.textContent = 'DEEPSEEK HARNESS · BOOT DIAGNOSTICS'
      const report = div(css.failed)
      report.setAttribute('role', 'alert')
      report.append(div(css.failedTitle, 'Failed to load plugins'))
      for (const id of failed) report.append(div(css.failedItem, id))
      if (this.failure !== undefined) report.append(div(css.failedItem, this.failure))
      this.matrix.replaceChildren(report)
      this.statusFoot.textContent = '插件挂载异常，请检查上述诊断信息'
      return
    }

    this.caption.textContent = 'DEEPSEEK HARNESS · Loading plugins…'
    const entries = [...this.states.entries()]
      .sort((a, b) => Number(a[1] !== 'active') - Number(b[1] !== 'active'))
      .reverse()
      .slice(0, 5)

    this.matrix.replaceChildren()
    entries.forEach(([id, state], idx) => {
      const row = div(css.bootRow)
      row.dataset.st = state === 'active' ? 'done' : 'loading'
      const num = div(css.bootIdx, String(idx + 1).padStart(2, '0'))
      const label = div(css.bootName, id)
      const status = div(css.bootStatus, state === 'active' ? '✓ READY' : 'FLOWING…')
      row.append(num, label, status)
      this.matrix.append(row)
    })

    const countText = this.total > 0 ? `${String(this.active.size)} / ${String(this.total)}` : `${String(this.active.size)}`
    this.statusFoot.textContent = `已挂载 ${countText} 个 Cordis 模块`
  }

  /** Grow progress monotonically as loader entries activate. */
  private updateProgress(): void {
    this.progress = this.total === 0 ? 0 : Math.min(this.active.size / this.total, 1)
    this.spinner.style.setProperty('--dsh-boot-arc', `${String(Math.round(72 + this.progress * 216))}deg`)
    this.masterFill.style.transform = `scaleX(${String(Math.max(0.08, this.progress))})`
  }
}
