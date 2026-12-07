/** Internal requests for the dedicated Windows desktop worker. */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Bounded UI Automation in a separate managed process. */
export interface DesktopUiaConfig {
  /** Register UI Automation tools; false keeps the Office-only composition. */
  enabled: boolean
  /** Select native or PowerShell; auto chooses PowerShell only after native startup is unavailable. */
  backend: 'auto' | 'native' | 'powershell'
  /** Maximum returned controls in one snapshot. */
  maxNodes: number
  /** Maximum visited controls, including filtered controls. */
  maxScanNodes: number
  /** Maximum child depth below the selected window. */
  maxDepth: number
  /** Native provider connection wait in milliseconds; PowerShell uses the outer request deadline. */
  connectionTimeoutMs: number
  /** Native provider transaction wait in milliseconds; PowerShell uses the outer request deadline. */
  transactionTimeoutMs: number
  /** Maximum age of the single retained snapshot in milliseconds. */
  snapshotTtlMs: number
}

/** Deployment limits and explicit access to desktop mutations. */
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
  /** UIA settings; its helper is separate from the Office STA worker. */
  uia: DesktopUiaConfig
}

/** Installed COM registrations; running instances are checked at invocation. */
export interface DesktopCapabilities {
  excel: boolean
  word: boolean
  outlook: boolean
}

/** Fixed operations understood by the worker; no command text is accepted. */
export type DesktopOperation = 'capabilities' | 'office_list' | 'excel_read' | 'excel_write'
  | 'word_outline' | 'outlook_draft' | 'clipboard_write' | 'system_query'
  | 'uia_capabilities' | 'uia_snapshot' | 'uia_invoke' | 'uia_set_value'

/** A serialized request whose output has passed JSON validation. */
export type DesktopInvoke = (
  operation: DesktopOperation,
  args: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal,
  owner: Agent,
) => Promise<Record<string, JsonValue>>
