export type ColorLevel = 0 | 1 | 2 | 3

export interface ColorDetectOptions {
  env?: Readonly<Record<string, string | undefined>>
  argv?: readonly string[]
  isTTY?: boolean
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
 * Zero-dependency stdout color level detection (0 = none, 1 = 16-color, 2 = 256-color, 3 = Truecolor).
 * Drop-in replacement for `supportsColor.stdout ? supportsColor.stdout.level : 0`.
 */
export function getStdoutColorLevel(options: ColorDetectOptions = {}): ColorLevel {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv

  if (argv.includes('--no-color') || argv.includes('--no-colors') || argv.includes('--color=false') || argv.includes('--color=never')) {
    return 0
  }
  if (argv.includes('--color=16m') || argv.includes('--color=full') || argv.includes('--color=truecolor')) {
    return 3
  }
  if (argv.includes('--color=256')) {
    return 2
  }
  if (argv.includes('--color') || argv.includes('--colors') || argv.includes('--color=true') || argv.includes('--color=always')) {
    return 1
  }

  const forced = parseForceColor(env.FORCE_COLOR)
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
