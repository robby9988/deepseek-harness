/** DSH defaults and application OSC colors for one xterm screen. */
import type { IDisposable, ITheme, Terminal } from '@xterm/xterm'

/* oxlint-disable typescript/no-non-null-assertion -- OSC widths/indices are checked; DSH defaults precede cursor reads. */
const ansiKeys = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const
const specialKeys = ['foreground', 'background', 'cursor'] as const

/**
 * Calibrated DSH defaults for the Ivory (day) terminal surface: the Klein Blue
 * cursor and selection tint, and an ANSI ramp whose every slot keeps WCAG AA
 * contrast against the warm ivory background.
 */
const LIGHT_PALETTE = {
  cursor: '#002fa7',
  cursorAccent: '#faf8f3',
  selectionBackground: '#d6e1f8',
  selectionForeground: '#14161a',
  selectionInactiveBackground: '#e5e0d3',
  black: '#14161a',
  red: '#b91c1c',
  green: '#16794a',
  yellow: '#9a5b06',
  blue: '#002fa7',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#5c6270',
  brightBlack: '#5c6270',
  brightRed: '#dc2626',
  brightGreen: '#15803d',
  brightYellow: '#b45309',
  brightBlue: '#0042d6',
  brightMagenta: '#9333ea',
  brightCyan: '#0369a1',
  brightWhite: '#2e333e',
} as const satisfies ITheme

/**
 * Calibrated DSH defaults for the Graphite (night) terminal surface: the Mecha
 * Red cursor and selection tint, and an ANSI ramp lifted to stay legible on the
 * near-black background.
 */
const DARK_PALETTE = {
  cursor: '#e62e2d',
  cursorAccent: '#ffffff',
  selectionBackground: '#3a2124',
  selectionForeground: '#eceef2',
  selectionInactiveBackground: '#262a32',
  black: '#1b1d22',
  red: '#f05252',
  green: '#34c77b',
  yellow: '#e6a832',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#38bdf8',
  white: '#cbd2de',
  brightBlack: '#7a8294',
  brightRed: '#ff6b6b',
  brightGreen: '#5ee19b',
  brightYellow: '#f5c451',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f4f6fa',
} as const satisfies ITheme

/** Keep program color overrides separate from the DSH defaults used by OSC resets. */
export class TerminalTheme implements IDisposable {
  private defaults: ITheme = {}
  private scheme: 'light' | 'dark' = 'light'
  private readonly indexed = new Map<number, string>()
  private readonly special = new Map<(typeof specialKeys)[number], string>()
  private readonly subscriptions: IDisposable[]

  /**
   * Observe complete OSC commands without consuming xterm's queries or color handling.
   * @param terminal - opened emulator owned by the mounted screen.
   */
  constructor(private readonly terminal: Terminal) {
    const observe = (code: number, change: (data: string) => void): IDisposable =>
      terminal.parser.registerOscHandler(code, (data) => { change(data); return false })
    this.subscriptions = [
      observe(4, (data) => {
        const parts = data.split(';')
        for (let i = 0; i + 1 < parts.length; i += 2) {
          const index = colorIndex(parts[i]!)
          const color = oscColor(parts[i + 1]!)
          if (index !== undefined && color !== undefined) this.indexed.set(index, color)
        }
      }),
      observe(104, (data) => {
        if (data === '') this.indexed.clear()
        else for (const part of data.split(';')) {
          const index = colorIndex(part)
          if (index !== undefined) this.indexed.delete(index)
        }
        this.apply()
      }),
      ...specialKeys.flatMap((key, offset) => [
        observe(10 + offset, (data) => {
          for (const [i, part] of data.split(';').entries()) {
            const target = specialKeys[offset + i]
            const color = oscColor(part)
            if (target !== undefined && color !== undefined) this.special.set(target, color)
          }
        }),
        observe(110 + offset, () => { this.special.delete(key); this.apply() }),
      ]),
    ]
  }

  /**
   * Apply changed DSH colors without replacing application-defined palette entries.
   * @param background - resolved opaque DSH background.
   * @param foreground - resolved DSH text color.
   * @param colorScheme - active DSH color scheme selecting the calibrated ANSI defaults.
   */
  update(background: string, foreground: string, colorScheme: 'light' | 'dark' = 'light'): void {
    if (this.defaults.background === background && this.defaults.foreground === foreground && this.scheme === colorScheme) return
    this.scheme = colorScheme
    this.defaults = { ...(colorScheme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE), background, foreground }
    this.apply()
  }

  /** Preferred cursor color after the initial DSH update, including OSC 12 overrides. */
  get cursor(): string { return this.special.get('cursor') ?? this.defaults.cursor! }

  /** Remove parser observers before the emulator is disposed. */
  dispose(): void { for (const subscription of this.subscriptions) subscription.dispose() }

  private apply(): void {
    const theme: ITheme = { ...this.defaults, ...Object.fromEntries(this.special) }
    for (const [index, color] of this.indexed) {
      if (index < ansiKeys.length) theme[ansiKeys[index]!] = color
      else (theme.extendedAnsi ??= [])[index - ansiKeys.length] = color
    }
    this.terminal.options.theme = theme
  }
}

function colorIndex(value: string): number | undefined {
  return /^\d+$/u.test(value) && Number(value) < 256 ? Number(value) : undefined
}

// XParseColor hashes truncate channels; rgb: channels scale. CSS #rgb has different semantics.
function oscColor(value: string): string | undefined {
  const rgb = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/iu.exec(value)
  let channels: string[]
  if (rgb !== null) {
    channels = rgb.slice(1)
    if (!channels.every(channel => channel.length === channels[0]!.length)) return
  } else {
    if (!/^#(?:[\da-f]{3}){1,4}$/iu.test(value)) return
    const width = (value.length - 1) / 3
    channels = [value.slice(1, width + 1), value.slice(width + 1, 2 * width + 1), value.slice(2 * width + 1)]
  }
  return `#${channels.map((channel) => {
    const n = rgb === null
      ? Number.parseInt(channel.padEnd(2, '0').slice(0, 2), 16)
      : Math.round(Number.parseInt(channel, 16) * 255 / (16 ** channel.length - 1))
    return n.toString(16).padStart(2, '0')
  }).join('')}`
}
