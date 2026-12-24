/** A2UI display preferences stored in the Host user-settings document. */

import z from '@deepseek-ai/schemastery'

/** Settings namespace owned by the A2UI client. */
export const A2UI_SETTINGS_NAMESPACE = 'ui-a2ui'

/** Field carrying the surface presentation mode. */
export const PRESENTATION_MODE_FIELD = 'presentationMode'

/** Presentation modes a user can choose for a rendered surface. */
export const A2UI_PRESENTATION_MODES = ['standard', 'simple'] as const

/** Presentation mode of a rendered A2UI surface. */
export type A2UIPresentationMode = typeof A2UI_PRESENTATION_MODES[number]

/** Render every component when no presentation preference is saved. */
export const DEFAULT_A2UI_PRESENTATION_MODE: A2UIPresentationMode = 'standard'

/** Durable A2UI section shared by the Host schema and browser scope. */
export interface A2UISettings {
  /** Surface presentation preference. */
  presentationMode: A2UIPresentationMode
}

/** Durable A2UI schema; also the wire envelope the browser scope validates against. */
export const A2UISettingsFields = {
  [PRESENTATION_MODE_FIELD]: z.union([...A2UI_PRESENTATION_MODES]).default(DEFAULT_A2UI_PRESENTATION_MODE),
}

/** Schema for shared configuration values. */
export const A2UISettingsSchema = z.object(A2UISettingsFields)
