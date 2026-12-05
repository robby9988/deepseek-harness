/** Historical Session data from removed product features; contains no producers or services. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionSeq } from './types.ts'

/** Historical action-card identity retained for existing Session records. */
export type ActionCardId = Branded<'ActionCardId'>
/** Historical kind-specific card data. */
export type ActionCardFields = Readonly<Record<string, JsonValue>>
/** Recorded action-card progress; this build has no action-card executor. */
export interface ActionCardDecision {
  readonly cardId: ActionCardId
  readonly action: string
  readonly phase: string
  readonly data?: ActionCardFields | undefined
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Historical card decision retained as log-only data without any action executor. */
    'action-cards/decision': ActionCardDecision
    /** Historical delivery receipt retained as log-only data; this build does not upload Session logs. */
    'session-log-deepseek/delivery-accepted': {
      /** Session identity carried by the former delivery. */
      sessionId: SessionId
      /** Accepted Session format generation; absence identifies version 0. */
      sessionFormatVersion?: number
      /** Last canonical event included in the former request. */
      throughSeq: SessionSeq
    }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Historical card status text is replayed unchanged.
     * @persistenceAttribution
     */
    'action-cards': { kind: 'action-cards'; through: SessionSeq } & ContextFormed
    /** Historical held-input notice from the removed computer-operation feature. */
    'cua-held-inputs': { kind: 'cua-held-inputs' } & Extract<ContextFormed, { form: 'notice' }>
    /** Historical input-release notice from the removed computer-operation feature. */
    'cua-inputs-released': { kind: 'cua-inputs-released' } & Extract<ContextFormed, { form: 'notice' }>
    /** Historical activity notice from the removed native computer-operation feature. */
    'cua-activity': { kind: 'cua-activity'; form: 'notice'; summary: string }
  }
}
