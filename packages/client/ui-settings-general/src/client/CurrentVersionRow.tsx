/** Installed release version in General Settings. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './CurrentVersionRow.module.css'

/** Props for the installed version label. */
export type CurrentVersionRowProps = PropsRuntime<'settings.general.group.updates.item'> & PropsLocale<'settings'>

/**
 * Render the version embedded by the client build.
 * @param props - runtime share and localized copy.
 * @returns the current release label, or nothing when build metadata is absent.
 */
export function CurrentVersionRow({ t }: CurrentVersionRowProps) {
  const version = process.env.DSH_CLIENT_VERSION
  return version === undefined ? null : <div className={css.row}>{t('general.currentVersion', { version })}</div>
}
