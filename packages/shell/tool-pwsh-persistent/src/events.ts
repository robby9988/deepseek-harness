/** Owner-scoped initialization and command lifetimes for persistent PowerShell extensions. @module */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import type { ToolRunContext, ToolsService } from '@deepseek-ai/dsh-tools'

/** One serialized command and the exact shell that will execute it. */
export interface PersistentPwshCommand {
  readonly owner: Agent
  readonly sessionId: TerminalSessionId
  readonly exec: ToolRunContext
  /** Includes the command deadline and caller cancellation. */
  readonly signal: AbortSignal
  /** True only before this shell's first model command. */
  readonly fresh: boolean
  /**
   * Execute trusted initialization before delegating the first model command.
   * Later commands and retained callbacks cannot use this capability.
   * @param script - extension-owned PowerShell source, never model input.
   * @param signal - optional narrower initialization deadline, fused with the command lifetime.
   * @returns bounded command output, including the existing exit-status marker.
   */
  initialize(script: string, signal?: AbortSignal): Promise<string>
  /**
   * Synchronize trusted extension state before this command is delegated.
   * The capability expires on delegation or when its awaited listener returns.
   * @param script - extension-owned source containing only trusted or encoded data.
   * @param signal - optional narrower deadline fused with this command's lifetime.
   * @returns bounded command output, including the existing exit-status marker.
   */
  synchronize(script: string, signal?: AbortSignal): Promise<string>
  /**
   * Close this owner's shell and discard its persistent state.
   * @param reason - cleanup diagnostic.
   * @returns completion after the session and its extensions settle.
   */
  reset(reason: string): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Wrap one serialized command. Extensions delegate once, keep authority
     * inside this awaited lifetime, and revoke and drain it before returning.
     * @param command - exact owner, shell, execution context, and initialization capability.
     * @mode waterfall
     */
    'pwsh-persistent/command'(this: Scoped<ToolsService>, command: PersistentPwshCommand, next: () => Promise<string>): Promise<string>
    /**
     * Release extension resources when a shell is reset, exits, or is disposed.
     * @param owner - exact shell owner.
     * @param sessionId - session being closed, including one no longer in the terminal registry.
     * @mode parallel
     */
    'pwsh-persistent/session-close'(this: Scoped<ToolsService>, owner: Agent, sessionId: TerminalSessionId): Promise<void>
  }
}
