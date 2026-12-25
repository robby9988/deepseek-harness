/** Unified Session Insights shell with Context, Performance, and Fleet sub-tabs. */

import { useEffect, useId, useState, type ReactElement } from 'react'
import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ContextSubView, type ContextSubViewProps } from './context/ContextSubView.tsx'
import { FleetSubView, type FleetSubViewProps } from './fleet/FleetSubView.tsx'
import { StatsView } from './performance/StatsView.tsx'
import type { StatsViewProps } from './performance/StatsTable.tsx'
import css from './InsightsView.module.css'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationFocusMap {
    /** Select one Insights sub-tab as the target of a Conversation View request. */
    'insights-tab': { readonly tab: 'context' | 'performance' | 'fleet' }
  }
}

/** Business face injected into the unified Insights shell. */
export interface InsightsViewInjected {
  readonly loadContext: ContextSubViewProps['loadContext']
  readonly loadFleet: FleetSubViewProps['loadFleet']
  readonly openSession: FleetSubViewProps['openSession']
}

/** Full props of the unified Insights Conversation View. */
export type InsightsViewProps = StatsViewProps & InjectFace<InsightsViewInjected>

type InsightsTab = 'context' | 'performance' | 'fleet'

/**
 * Render the Session Insights shell and consume one-shot sub-tab focus requests.
 * @param props - performance View props plus Context, Fleet, and Workspace callbacks.
 * @returns the selected Insights sub-view beneath its sticky tab strip.
 */
export function InsightsView(props: InsightsViewProps): ReactElement {
  const {
    loadContext, loadFleet, openSession, sessionId, viewRequest, completeViewRequest,
    inspectCall, inspectRequest, t,
  } = props
  const [tab, setTab] = useState<InsightsTab>('performance')
  const id = useId()

  useEffect(() => {
    if (viewRequest?.view !== 'insights' || viewRequest.focus.kind !== 'insights-tab') return
    setTab(viewRequest.focus.tab)
    completeViewRequest()
  }, [completeViewRequest, viewRequest])

  return (
    <div className={css.root}>
      <div className={css.header}>
        <SegmentedControl<InsightsTab>
          id={id}
          label={t('insights.tabs')}
          value={tab}
          options={[
            { value: 'context', label: t('insights.context') },
            { value: 'performance', label: t('insights.performance') },
            { value: 'fleet', label: t('insights.fleet') },
          ]}
          onChange={setTab}
        />
      </div>
      <div
        className={css.panel}
        id={`${id}-${tab}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${tab}`}
      >
        {tab === 'performance' && <StatsView {...props} />}
        {tab === 'context' && (
          <ContextSubView
            sessionId={sessionId}
            loadContext={loadContext}
            inspectCall={inspectCall}
            inspectRequest={inspectRequest}
            t={t}
          />
        )}
        {tab === 'fleet' && (
          <FleetSubView sessionId={sessionId} loadFleet={loadFleet} openSession={openSession} t={t} />
        )}
      </div>
    </div>
  )
}
