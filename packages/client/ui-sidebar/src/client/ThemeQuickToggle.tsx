/**
 * Sidebar footer Day/Night quick switcher. The wide column renders a two-item
 * segmented control naming each palette; the collapsed rail renders one icon
 * button that toggles to the other scheme. Selection follows the resolved
 * active color scheme, so `system` preference shows the scheme it resolved to;
 * the Appearance row in settings keeps the three-state preference.
 */
import clsx from 'clsx'
import type { CSSProperties } from 'react'
import { IconDarkOutlineMedium, IconLightOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarKey } from './locales.ts'
import css from './ThemeQuickToggle.module.css'

/** Injected business face: the theme preference write. */
export interface ThemeQuickToggleInjected {
  /** Switch the theme preference to one resolved scheme. */
  setTheme: (id: 'light' | 'dark') => void
}

/** Full component props: runtime share + locale seat + injected face. */
export type ThemeQuickToggleComponentProps =
  PropsRuntime<'sidebar.footer.action'> & PropsLocale<'sidebar'> & ThemeQuickToggleInjected

/** The two schemes the quick switcher writes, in control order. */
const SCHEMES: readonly { id: 'light' | 'dark'; labelKey: SidebarKey; Icon: typeof IconLightOutlineMedium }[] = [
  { id: 'light', labelKey: 'quickToggle.light', Icon: IconLightOutlineMedium },
  { id: 'dark', labelKey: 'quickToggle.dark', Icon: IconDarkOutlineMedium },
]

/**
 * Render the quick switcher for the sidebar column it was handed.
 * @param props - composed slot props.
 * @returns the segmented control in the wide column, the icon button in the rail.
 */
export function ThemeQuickToggle({ wide, t, useTheme, setTheme }: ThemeQuickToggleComponentProps) {
  const colorScheme = useTheme(s => s.active.colorScheme)
  if (!wide) {
    const Icon = colorScheme === 'dark' ? IconLightOutlineMedium : IconDarkOutlineMedium
    return (
      <Tooltip label={t('quickToggle.label')} side="right" delayMs={500}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('quickToggle.label')}
          onClick={() => { setTheme(colorScheme === 'dark' ? 'light' : 'dark') }}
        >
          <Icon size={18} />
        </button>
      </Tooltip>
    )
  }
  return (
    <div
      className={css.group}
      role="group"
      aria-label={t('quickToggle.label')}
      style={{ '--dsh-quick-toggle-index': colorScheme === 'dark' ? '1' : '0' } as CSSProperties}
    >
      <span className={css.indicator} aria-hidden="true" />
      {SCHEMES.map(({ id, labelKey, Icon }) => (
        <button
          key={id}
          type="button"
          className={clsx(css.option, colorScheme === id && css.selected)}
          aria-pressed={colorScheme === id}
          onClick={() => { setTheme(id) }}
        >
          <Icon size={13} />
          {t(labelKey)}
        </button>
      ))}
    </div>
  )
}
