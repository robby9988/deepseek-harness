/** Reusable Misi Brain-Leaf-Maze vector emblem with automatic compact LOD below 28px. */
import type { IconProps } from './icons/props.ts'

/** Native square viewBox of the Misi brain-leaf-maze mark. */
export const MISI_LOGO_VIEWBOX = { width: 100, height: 100 } as const

/** Full-detail outer contour, stem, and labyrinth leaf-vein paths in the 100×100 coordinate space. */
export const MISI_LOGO_INK_PATHS: readonly string[] = [
  'M 45.3 94.0 L 45.3 85.8 C 45.3 81.8 42.4 79.4 37.8 79.4 C 33.0 79.4 29.4 76.6 28.2 72.6 C 21.6 71.0 17.6 64.8 18.7 57.6 C 12.6 52.8 12.6 44.2 18.2 39.2 C 16.0 32.8 18.6 26.8 24.4 24.4 C 24.0 17.6 28.4 13.0 34.8 12.6 C 37.6 6.2 46.8 5.4 50.0 12.2',
  'M 50.0 12.2 C 53.2 5.4 62.4 6.2 65.2 12.6 C 69.8 13.0 73.2 15.6 74.8 18.8',
  'M 78.9 26.8 C 82.8 30.6 83.4 35.4 81.8 39.2 C 87.4 44.2 87.4 52.8 81.3 57.6 C 82.4 64.8 78.4 71.0 71.8 72.6 C 70.6 76.6 67.0 79.4 62.2 79.4 C 57.6 79.4 54.7 81.8 54.7 85.8 L 54.7 94.0',
  'M 34.8 12.6 C 35.2 14.8 35.9 16.4 36.8 17.6',
  'M 65.2 12.6 C 64.8 14.8 64.1 16.4 63.2 17.6',
  'M 24.4 24.4 L 30.5 30.8',
  'M 18.7 57.6 C 20.6 58.9 22.5 59.5 24.4 59.7',
  'M 81.3 57.6 C 79.4 58.9 77.5 59.5 75.6 59.7',
  'M 28.2 72.6 L 32.2 68.5',
  'M 71.8 72.6 L 67.8 68.5',
  'M 50.0 12.2 L 50.0 37.2',
  'M 50.0 46.2 L 50.0 68.0',
  'M 50.0 29.0 L 57.2 22.0 L 57.2 14.5',
  'M 57.2 22.0 L 63.2 26.6 L 68.2 21.6',
  'M 42.9 14.5 L 42.9 22.0 L 37.0 26.8 L 32.0 21.8',
  'M 37.0 26.8 L 37.0 46.2',
  'M 50.0 46.5 L 43.0 39.5 L 43.0 31.8',
  'M 50.0 46.5 L 57.0 39.5 L 57.0 31.8',
  'M 50.0 59.5 L 35.2 44.7 L 28.6 44.7 L 28.6 38.6 L 24.4 34.4',
  'M 41.8 51.3 L 24.0 51.3 Q 21.8 51.3 21.8 49.0 L 21.8 45.0',
  'M 50.0 59.5 L 63.2 46.3',
  'M 58.2 51.3 L 68.5 51.3 L 72.0 47.8',
  'M 71.5 41.4 L 71.5 38.5 L 75.6 34.4',
  'M 46.5 73.0 L 31.2 57.8',
  'M 41.5 68.0 L 41.5 59.8',
  'M 38.8 73.8 L 28.6 63.8',
  'M 58.0 66.8 L 58.0 59.8',
  'M 62.6 73.2 L 73.8 62.0',
]

/** Continuous Klein Blue breakthrough path from the stem through the maze exit. */
export const MISI_LOGO_BLUE_PATH =
  'M 50.0 94.0 L 50.0 78.2 Q 50.0 75.8 51.8 74.1 L 76.2 51.2 C 79.4 48.2 78.2 42.2 72.6 42.2 L 65.8 42.2 Q 63.3 42.2 63.3 39.6 L 63.3 33.8 Q 63.3 31.3 65.8 31.3 L 68.4 31.3 L 78.7 21.0'

/** Terminal Mecha Red exit dot geometry in the 100×100 coordinate space. */
export const MISI_LOGO_RED_DOT = { cx: 82.4, cy: 17.4, r: 2.8 } as const

/** Simplified small-size LOD contour and primary veins for 16px–28px icon footprints. */
export const MISI_LOGO_COMPACT_INK_PATHS: readonly string[] = [
  'M 41.5 92.5 L 41.5 84.0 C 41.5 79.8 38.0 77.2 33.0 76.8 C 20.5 75.2 13.5 63.2 15.8 51.5 C 12.2 42.5 15.2 28.8 24.2 22.2 C 26.8 11.2 43.4 6.2 50.0 14.4 C 56.6 6.2 69.5 10.2 74.0 18.8',
  'M 80.2 29.6 C 86.6 38.6 87.2 51.4 81.8 60.8 C 80.0 71.0 73.0 76.4 67.0 76.8 C 62.0 77.2 58.5 79.8 58.5 84.0 L 58.5 92.5',
  'M 50.0 14.4 L 50.0 59.0',
  'M 50.0 54.0 L 29.5 36.5',
  'M 50.0 37.5 L 36.5 25.5',
]

/** Simplified Klein Blue breakthrough path for compact 16px–28px renderings. */
export const MISI_LOGO_COMPACT_BLUE_PATH =
  'M 50.0 92.5 L 50.0 74.5 Q 50.0 71.2 52.6 69.0 L 73.8 50.8 C 77.6 47.4 76.2 40.6 70.0 40.6 L 64.5 40.6 Q 61.2 40.6 61.2 37.4 L 61.2 33.6 Q 61.2 30.6 64.2 30.6 L 67.4 30.6 L 77.4 20.6'

/** Enlarged Mecha Red exit dot for compact 16px–28px renderings. */
export const MISI_LOGO_COMPACT_RED_DOT = { cx: 84.4, cy: 14.8, r: 6.2 } as const

/** Native viewBox of {@link MISI_WORDMARK_PATHS}. */
export const MISI_WORDMARK_VIEWBOX = { width: 132, height: 34 } as const

/** Geometric wide-tracked MISI letterform paths (font-independent). */
export const MISI_WORDMARK_PATHS: readonly string[] = [
  'M 2 32 V 2 H 6.6 L 18 22.0 L 29.4 2 H 34 V 32 H 29.6 V 10.4 L 19.6 27.6 H 16.4 L 6.4 10.4 V 32 Z',
  'M 54 2 H 58.5 V 32 H 54 Z',
  'M 102.4 8.2 C 100.2 6.0 96.8 4.9 92.0 4.9 C 86.2 4.9 82.6 7.2 82.6 10.6 C 82.6 13.8 85.4 15.1 93.0 16.2 C 100.8 17.3 105.0 20.0 105.0 24.8 C 105.0 30.0 99.8 32.6 92.0 32.6 C 86.0 32.6 81.2 30.8 78.0 27.4 L 80.8 24.3 C 83.6 27.2 87.2 28.7 92.2 28.7 C 97.6 28.7 100.6 26.8 100.6 23.9 C 100.6 20.9 98.2 19.5 91.0 18.5 C 83.0 17.4 78.4 15.0 78.4 10.2 C 78.4 5.0 83.8 1.5 92.0 1.5 C 97.6 1.5 101.8 3.0 104.8 5.6 Z',
  'M 125.5 2 H 130 V 32 H 125.5 Z',
]

/** Display options for the Misi brain-leaf-maze brand mark. */
export interface MisiLogoProps extends IconProps {
  /** Level of detail: `auto` selects compact at `<= 28px` and full above it. */
  variant?: 'auto' | 'full' | 'compact' | undefined
  /** Color treatment: `brand` uses theme ink + Klein Blue + Mecha Red; `monochrome` uses `currentColor`. */
  tone?: 'brand' | 'monochrome' | undefined
}

/**
 * Render the Misi brain-leaf-maze brand mark.
 * @param props.size - square edge in px (default 24).
 * @param props.className - extra class for layout placement.
 * @param props.variant - geometric detail level (`auto` selects compact at `<= 28px`).
 * @param props.tone - palette mode (`brand` for dual-theme tri-color, `monochrome` for `currentColor`).
 * @returns the brand mark svg (aria-hidden; pair with the wordmark for accessibility).
 */
export function MisiLogo({ size = 24, className, variant = 'auto', tone = 'brand' }: MisiLogoProps) {
  const compact = variant === 'compact' || (variant === 'auto' && size <= 28)
  const inkPaths = compact ? MISI_LOGO_COMPACT_INK_PATHS : MISI_LOGO_INK_PATHS
  const bluePath = compact ? MISI_LOGO_COMPACT_BLUE_PATH : MISI_LOGO_BLUE_PATH
  const redDot = compact ? MISI_LOGO_COMPACT_RED_DOT : MISI_LOGO_RED_DOT
  const strokeWidth = compact ? 6.0 : 2.5
  const ink = tone === 'monochrome' ? 'currentColor' : 'var(--dsh-brand-mark-ink, currentColor)'
  const blue = tone === 'monochrome' ? 'currentColor' : 'var(--dsh-brand-mark-path, #002fa7)'
  const red = tone === 'monochrome' ? 'currentColor' : 'var(--dsh-brand-mark-spark, #e62e2d)'

  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox={`0 0 ${MISI_LOGO_VIEWBOX.width} ${MISI_LOGO_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <g stroke={ink} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
        {inkPaths.map((d, index) => <path key={index} d={d} />)}
      </g>
      <path d={bluePath} stroke={blue} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={redDot.cx} cy={redDot.cy} r={redDot.r} fill={red} />
    </svg>
  )
}
