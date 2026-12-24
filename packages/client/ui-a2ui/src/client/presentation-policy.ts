/** A2UI surface presentation preference, live immediately and reconciled with accepted Host settings. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { DEFAULT_A2UI_PRESENTATION_MODE, type A2UIPresentationMode, type A2UISettings } from '../a2ui-settings.ts'

/** Shared live preference for the settings row and every rendered surface. */
export class A2UIPresentationPolicy {
  private readonly unsubscribe: () => void
  /** Current choice, reconciled with accepted Host settings when available. */
  readonly mode = createSnapshotStore<A2UIPresentationMode>(DEFAULT_A2UI_PRESENTATION_MODE)

  /** @param host - A2UI settings scope persisted through the Host. */
  constructor(private readonly host: ConfigForm<A2UISettings>) {
    const adopt = (): void => {
      const accepted = host.getSnapshot().value?.presentationMode
      if (accepted !== undefined) this.mode.set(accepted)
    }
    this.unsubscribe = host.subscribe(adopt)
    adopt()
  }

  /** Release the accepted-value subscription. */
  dispose(): void { this.unsubscribe() }

  /**
   * Publish a choice immediately and queue its Host write. A Host that cannot
   * persist the choice leaves the local preference usable.
   * @param mode - Surface presentation selected by the user.
   */
  setMode(mode: A2UIPresentationMode): void {
    if (mode === this.mode.getSnapshot()) return
    this.mode.set(mode)
    void this.host.set('presentationMode', mode).catch((_error: unknown) => {
      // The local choice remains usable when persistence is unavailable.
    })
  }
}
