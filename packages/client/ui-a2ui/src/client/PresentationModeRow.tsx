/** General Settings row choosing how agent-authored surfaces are presented. */
import { useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIPresentationMode } from '../a2ui-settings.ts'
import css from './PresentationModeRow.module.css'

/** Registration-side face of the settings row. */
export interface PresentationModeRowInjected {
  /** Live presentation preference shared with every rendered surface. */
  readonly hooks: { readonly presentationMode: HostObservable<A2UIPresentationMode> }
  /** Change the presentation preference. */
  readonly setPresentationMode: (mode: A2UIPresentationMode) => void
}

/** Full props of the settings row. */
export type PresentationModeRowProps =
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'a2ui'>
  & InjectFace<PresentationModeRowInjected>

/**
 * Render the surface presentation selector.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
export function PresentationModeRow({ usePresentationMode, setPresentationMode, t }: PresentationModeRowProps) {
  const [open, setOpen] = useState(false)
  const selectorRef = useRef<HTMLButtonElement>(null)
  const mode = usePresentationMode(value => value)
  const selected = mode === 'simple' ? 'simple' : 'standard'
  const selector = (
    <button
      ref={selectorRef}
      type="button"
      className={css.selector}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => { setOpen(value => !value) }}
    >
      {t(selected === 'simple' ? 'settings.simple' : 'settings.standard')}
      <IconChevronDownOutlineRegular className={css.chevron} />
    </button>
  )
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t('settings.title')}</div>
        <div className={css.desc}>{t('settings.description')}</div>
      </div>
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        items={[
          { id: 'standard', label: t('settings.standard') },
          { id: 'simple', label: t('settings.simple') },
        ]}
        selectedId={selected}
        align="end"
        portal
        anchor={selector}
        onSelect={(id) => {
          selectorRef.current?.focus({ preventScroll: true })
          setOpen(false)
          setPresentationMode(id === 'simple' ? 'simple' : 'standard')
        }}
      />
    </div>
  )
}
