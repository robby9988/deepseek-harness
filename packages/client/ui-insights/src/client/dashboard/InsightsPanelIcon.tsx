/** Sidebar entry glyph for the global Usage Insights panel. */

import type { ReactNode } from 'react'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the Usage Insights icon at the size the sidebar asks for.
 * @param props - sidebar icon share with requested edge length.
 * @returns product outline icon element.
 */
export function InsightsPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconDataOutlineRegular size={size} />
}
