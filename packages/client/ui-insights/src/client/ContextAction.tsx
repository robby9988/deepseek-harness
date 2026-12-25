/** Context-meter footer action opening the Session's Context Insights tab. */

import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ContextAction.module.css'

/** Business callback injected into the context-meter action. */
export interface ContextActionInjected {
  /** Open Context Insights for the owning Session. */
  readonly open: () => void
}

/** Composed props of the context-meter action. */
export type ContextActionProps = PropsRuntime<'conversation.context.actions'>
  & InjectFace<ContextActionInjected>
  & PropsLocale<'ui-insights'>

/**
 * Render the context-meter footer action.
 * @param props - owner dismissal, navigation callback, and locale seat.
 * @returns a full-width action button.
 */
export function ContextAction({ onDismiss, open, t }: ContextActionProps): ReactElement {
  return <button type="button" className={css.action} onClick={() => { onDismiss(); open() }}>{t('insights.inspectContext')}</button>
}
