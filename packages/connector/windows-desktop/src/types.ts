/** Internal requests for the dedicated Windows Office, clipboard, CIM, and notification workers. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Permission-aware OS notification listener and explicit existing-Session routing. */
export interface DesktopNotificationConfig {
  /** Listen only when package identity and OS consent are already present. */
  enabled: boolean
  /** Maximum native event ids retained while the Host consumes results. */
  maxQueued: number
  /** Native event wait; must be less than the outer desktop deadline. */
  waitMs: number
  /** Exact allowed AppUserModelIDs; empty keeps notifications local and unforwarded. */
  appIds: string[]
  /** Existing live Session id to wake; empty emits events without model input. */
  forwardToSession: string
  /** Maximum automatic notices delivered within any rolling minute. */
  maxForwardsPerMinute: number
}

/** Deployment limits and explicit access to Office and clipboard mutations. */
export interface DesktopConfig {
  /** Windows PowerShell or PowerShell 7 executable name or absolute path. */
  executable: string
  /** Deadline for a dispatched request, including worker startup, in milliseconds. */
  timeoutMs: number
  /** Maximum time to confirm the managed worker range has exited, in milliseconds. */
  shutdownTimeoutMs: number
  /** Maximum listed items or scanned Word paragraphs per request. */
  maxItems: number
  /** Maximum cells in a contiguous Excel range. */
  maxCells: number
  /** Maximum characters in a text input or individual cell value. */
  maxTextChars: number
  /** Maximum UTF-8 bytes in a complete worker response frame. */
  maxResultBytes: number
  /** Maximum UTF-8 bytes in a complete worker request frame. */
  maxRequestBytes: number
  /** Expose mutation tools while retaining mandatory per-call host approval. */
  enableMutations: boolean
  /** OS event subscription and opt-in Session routing. */
  notifications: DesktopNotificationConfig
}

/** Installed COM registrations; running instances are checked at invocation. */
export interface DesktopCapabilities {
  excel: boolean
  word: boolean
  outlook: boolean
}

/** Fixed operations understood by the Office and notification workers; no command text is accepted. */
export type DesktopOperation = 'capabilities' | 'office_list' | 'excel_read' | 'excel_write'
  | 'word_outline' | 'outlook_draft' | 'clipboard_write' | 'system_query'
  | 'notifications_capabilities' | 'notifications_start' | 'notifications_next' | 'notifications_close'

/** A serialized request whose output has passed JSON validation. */
export type DesktopInvoke = (
  operation: DesktopOperation,
  args: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal,
  owner: Agent,
) => Promise<Record<string, JsonValue>>
