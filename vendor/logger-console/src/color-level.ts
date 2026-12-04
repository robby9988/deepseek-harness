/** Stdout color controls and terminal-capability detection for the Node console exporter. */

/** Supported ANSI palettes: none, 16 colors, 256 colors, and truecolor. */
export type ColorLevel = 0 | 1 | 2 | 3

/** Detector inputs; omitted fields use the process environment, arguments, and stdout capabilities. */
export interface ColorDetectOptions {
  /** Environment used for explicit color controls and automatic detection. */
  env?: Readonly<Record<string, string | undefined>>
  /** Arguments to inspect for color flags, stopping at the first `--`. */
  argv?: readonly string[]
  /** Whether stdout is a terminal; a pipe has no automatic color support. */
  isTTY?: boolean
  /** Terminal color depth in bits, when the stream provides a depth detector. */
  getColorDepth?: () => number
}

function parseForceColor(raw: string | undefined): ColorLevel | undefined {
  if (raw === undefined) return undefined
  const val = raw.trim().toLowerCase()
  if (val === '' || val === 'true') return 1
  if (val === 'false' || val === '0') return 0
  const n = Number(val)
  if (n === 0) return 0
  if (n === 1) return 1
  if (n === 2) return 2
  if (n >= 3) return 3
  return 1
}

/**
 * Detect stdout's color level from explicit controls or its terminal capabilities.
 * `FORCE_COLOR` overrides basic enable/disable flags; zero disables every depth flag. Otherwise an explicit
 * depth flag selects its palette before positive forced levels. Arguments after `--` are positional.
 * @param options Detector inputs; omitted fields use the running process and stdout.
 * @returns Zero for disabled color, or the selected ANSI palette level.
 * @throws When the terminal's color-depth detector throws.
 */
export function getStdoutColorLevel(options: ColorDetectOptions = {}): ColorLevel {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const terminator = argv.indexOf('--')
  const flags = new Set(terminator < 0 ? argv : argv.slice(0, terminator))
  const disabled = flags.has('--no-color') || flags.has('--no-colors')
    || flags.has('--color=false') || flags.has('--color=never')
  const enabled = flags.has('--color') || flags.has('--colors')
    || flags.has('--color=true') || flags.has('--color=always')
  const forced = parseForceColor(env.FORCE_COLOR) ?? (disabled ? 0 : enabled ? 1 : undefined)

  if (forced === 0) return 0
  if (flags.has('--color=16m') || flags.has('--color=full') || flags.has('--color=truecolor')) {
    return 3
  }
  if (flags.has('--color=256')) {
    return 2
  }
  if (forced !== undefined) return forced

  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0
  if (env.TERM === 'dumb') return 0

  const isTTY = options.isTTY ?? Boolean(process.stdout?.isTTY)
  if (!isTTY) return 0

  const depthFn = options.getColorDepth ?? (typeof process.stdout?.getColorDepth === 'function' ? () => process.stdout.getColorDepth(env as NodeJS.ProcessEnv) : undefined)
  if (depthFn) {
    const depth = depthFn()
    if (depth >= 24) return 3
    if (depth >= 8) return 2
    if (depth >= 4) return 1
    return 0
  }

  if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') return 3
  if (env.TERM && /-256(color)?$/iu.test(env.TERM)) return 2
  return 1
}
