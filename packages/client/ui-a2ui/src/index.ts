/** Host registration for browser A2UI preferences. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'
import type { A2UIPresentationMode } from './a2ui-settings.ts'
import z from '@deepseek-ai/schemastery'
import { A2UISettingsFields } from './a2ui-settings.ts'

export {
  A2UI_SETTINGS_NAMESPACE, A2UI_PRESENTATION_MODES, DEFAULT_A2UI_PRESENTATION_MODE, PRESENTATION_MODE_FIELD,
  type A2UIPresentationMode, type A2UISettings,
} from './a2ui-settings.ts'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Surface presentation mode. */
  presentationMode: Volatile<A2UIPresentationMode>
}

/** Live preferences projected to the browser. */
export const Config = z.object({
  presentationMode: A2UISettingsFields.presentationMode.volatile(),
})

/**
 * Host preferences are consumed through the configuration form projection.
 * @param ctx - Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
