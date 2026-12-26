/** Fixed artwork choices for the official Misi home emblem. */

/** Visual parameters for the resting Brain-Leaf-Maze watermark and click-triggered breakthrough pulse. */
export interface WhaleArtwork {
  /** Resting opacity multiplier for the architectural maze contour. */
  restingOpacity: number
  /** Peak opacity multiplier during the Klein Blue to Mecha Red breakthrough pulse. */
  activeOpacity: number
  /** Maximum canvas redraw frequency while a pulse is active. */
  frameRate: number
  /** Total lifetime of one interruptible click pulse in milliseconds. */
  rippleDurationMs: number
}

/** The official Misi home artwork; these values are part of the design, not deployment settings. */
export const WHALE_ARTWORK: WhaleArtwork = {
  restingOpacity: 0.08,
  activeOpacity: 0.62,
  frameRate: 60,
  rippleDurationMs: 2600,
}
