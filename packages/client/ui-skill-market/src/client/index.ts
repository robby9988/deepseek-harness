/**
 * Skills tab, browser half: contributes the Skills tab on the Plugins page via `plugins.tab`
 * to browse configured skill sources, inspect files and local security audits, and manage installed skills.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-skill-manager/types'
import type {} from '@deepseek-ai/dsh-skill-market/types'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { SkillMarketSection } from './SkillMarketSection.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type SkillMarketLocaleKey } from './locales.ts'
import { SkillMarketController } from './skill-store.ts'

export type { SkillMarketFace, SkillMarketState } from './skill-store.ts'
export type { SkillMarketLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Skills tab copy on the Plugins page. */
    'skillMarket': SkillMarketLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'skillMarket'

/** Services the Skills tab reads. */
export const inject = ['slots', 'locale', 'remote', 'remote.skillMarket', 'remote.skillManager']

/**
 * Contribute the Skills tab to the Plugins page and follow Host invalidations.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-skill-market: dictionaries')
  const controller = new SkillMarketController(ctx)
  ctx.effect(() => () => { controller.dispose() }, 'ui-skill-market: controller')
  ctx.effect(() => {
    const disposers = [
      ctx.remote.$on('skill-market/changed', () => { controller.sourcesChanged() }),
      ctx.remote.$on('skill-manager/changed', () => { controller.installedChanged() }),
      ctx.on('connection/reset', () => { controller.connectionReset() }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'ui-skill-market: host invalidations')
  const face = controller.face()
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('plugins.tab', () => ctx.slots.register({
    name: 'plugins.tab', id: 'skills', order: 20, label: () => t('title'), locale: NS, inject: () => face,
  }, SkillMarketSection))
}
