/** Inline Misi pulsing Brain-Leaf-Maze vein indicator for the running Chat status. */
import {
  MISI_LOGO_COMPACT_BLUE_PATH,
  MISI_LOGO_COMPACT_INK_PATHS,
  MISI_LOGO_COMPACT_RED_DOT,
  MISI_LOGO_VIEWBOX,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './ChatView.module.css'

/**
 * Render the decorative running Misi vein indicator; CSS owns the Klein Blue
 * flow and Mecha Red exit pulse, collapsing cleanly under reduced motion and
 * forced-colors modes.
 * @returns inline SVG indicator with zero inline styles or SMIL elements.
 */
export function RunningWhaleTail() {
  return (
    <span className={css.runningIcon} aria-hidden="true">
      <svg
        className={css.runningSvg}
        width="100%"
        height="100%"
        viewBox={`0 0 ${MISI_LOGO_VIEWBOX.width} ${MISI_LOGO_VIEWBOX.height}`}
        fill="none"
      >
        <g className={css.runningVeins} strokeLinecap="round" strokeLinejoin="round">
          {MISI_LOGO_COMPACT_INK_PATHS.map((d, index) => <path key={index} d={d} />)}
        </g>
        <path
          className={css.runningPathBase}
          d={MISI_LOGO_COMPACT_BLUE_PATH}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={css.runningPathPulse}
          d={MISI_LOGO_COMPACT_BLUE_PATH}
          pathLength={100}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle
          className={css.runningSpark}
          cx={MISI_LOGO_COMPACT_RED_DOT.cx}
          cy={MISI_LOGO_COMPACT_RED_DOT.cy}
          r={MISI_LOGO_COMPACT_RED_DOT.r}
        />
      </svg>
    </span>
  )
}
