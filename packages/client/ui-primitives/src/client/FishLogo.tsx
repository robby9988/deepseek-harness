import type { IconProps } from './icons/props.ts'
import { MISI_LOGO_BLUE_PATH, MISI_LOGO_VIEWBOX, MisiLogo } from './MisiLogo.tsx'

/** Native viewBox of {@link FishLogo} (retained compatibility alias for {@link MISI_LOGO_VIEWBOX}). */
export const FISH_LOGO_VIEWBOX = MISI_LOGO_VIEWBOX

/** Breakthrough path data exported for compatibility consumers composing around the primary brand mark. */
export const FISH_LOGO_PATH = MISI_LOGO_BLUE_PATH

/**
 * Render the Misi brand mark through the historical `FishLogo` export so existing consumers pick up the new identity.
 * @param props.size - square edge in px (default 24).
 * @param props.className - extra class for layout placement.
 * @returns the Misi logo svg (aria-hidden; pair with the wordmark for accessibility).
 */
export function FishLogo({ size = 24, className }: IconProps) {
  return <MisiLogo size={size} className={className} />
}
