import type { IconProps } from './icons/props.ts'
import {
  MISI_LOGO_COMPACT_BLUE_PATH,
  MISI_LOGO_COMPACT_INK_PATHS,
  MISI_LOGO_COMPACT_RED_DOT,
  MISI_WORDMARK_PATHS,
} from './MisiLogo.tsx'

/** Display options for the official Misi brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading brain-leaf-maze mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the official Misi wordmark lockup.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading brand mark.
 * @returns the wordmark svg (aria-hidden decorative brand art).
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 96 : 66
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={includeMark ? '0 0 96 24' : '30 0 66 24'}
      fill="none"
      aria-hidden="true"
    >
      {includeMark && (
        <g transform="translate(0 1) scale(0.22)">
          <g
            stroke="var(--dsh-brand-mark-ink, currentColor)"
            strokeWidth={6.0}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {MISI_LOGO_COMPACT_INK_PATHS.map((d, index) => <path key={index} d={d} />)}
          </g>
          <path
            d={MISI_LOGO_COMPACT_BLUE_PATH}
            stroke="var(--dsh-brand-mark-path, #002fa7)"
            strokeWidth={6.0}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle
            cx={MISI_LOGO_COMPACT_RED_DOT.cx}
            cy={MISI_LOGO_COMPACT_RED_DOT.cy}
            r={MISI_LOGO_COMPACT_RED_DOT.r}
            fill="var(--dsh-brand-mark-spark, #e62e2d)"
          />
        </g>
      )}
      <g transform="translate(31 4.5) scale(0.47)" fill="currentColor">
        {MISI_WORDMARK_PATHS.map((d, index) => <path key={index} d={d} />)}
      </g>
    </svg>
  )
}
