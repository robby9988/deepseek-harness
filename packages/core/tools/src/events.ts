/** Tool contribution changes and shared execution policy events. @module */
import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { ToolExecution, ToolDispatchExecution, ToolExecutionResult, PreToolDecision, PostToolDecision } from './contracts.ts'
import type { ToolsService } from './index.ts'
import type { ToolExecutionMetrics } from './metrics.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Allow, deny, cancel, or ask before dispatch. `next()` delegates to allow;
     * `cancel` selects the canonical pre-dispatch cancellation result, and missing
     * approval support turns `ask` into denial. Async gates must observe
     * `exec.signal`; the registry rechecks cancellation after they settle but
     * never abandons their promise.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the pending call (name, parsed arguments, caller agent).
     * @mode waterfall
     */
    'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
    /**
     * Around-dispatch waterfall for timeout, retry, or metrics. `next()` returns
     * a normalized result; wrappers may change only `exec.signal`, while call
     * identity remains immutable. The registry re-fuses the original caller
     * signal before the body, so replacement cannot detach caller cancellation;
     * wrappers must still restore their signal and reach quiescence.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the allowed call about to dispatch (name, parsed arguments, caller agent, signal).
     * @mode waterfall
     */
    'tools/execute'(this: Scoped<ToolsService>, exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult>
    /**
     * Accept, replace, enrich, or block a normalized dispatch result. `next()`
     * accepts it unchanged; thrown tools still reach this waterfall as errors. Async
     * listeners must observe `exec.signal`; after they settle, caller
     * cancellation replaces only a successful accepted outcome with the code
     * selected by whether the tool body was invoked.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent's calls.
     * @param exec - the call that just ran (name, parsed arguments, caller agent).
     * @param result - the dispatch outcome a listener may accept, replace, or block.
     * @mode waterfall
     */
    'tools/post-execute'(this: Scoped<ToolsService>, exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>
    /**
     * Observe the frozen, lossless-JSON final outcome. Listener failures are contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): keyed by `exec.agent`.
     * @param exec - the execution object that traversed the pipeline.
     * @param result - a deep-frozen snapshot of the final returned result.
     * @mode emit
     */
    'tools/result'(this: Scoped<ToolsService>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): undefined
    /**
     * Observe a completed invocation when `tools.executionMetrics` is enabled.
     * Durations stop before result observers run. Metrics are frozen, contain no
     * arguments or results, and are neither model-visible nor persisted in Sessions.
     * Listener failures are contained and do not prevent later listeners from running.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): keyed by the calling Agent.
     * Calls skipped by the batch scheduler before preparation emit no timing event.
     * @param metrics - call identity, outcome, and mutually exclusive stage durations.
     * @mode emit
     */
    'tools/metrics'(this: Scoped<ToolsService>, metrics: Readonly<ToolExecutionMetrics>): undefined
    /**
     * A tool was registered or unregistered, a registry inclusion changed, a
     * scoped restriction changed, or a root registry was selected or unloaded.
     * Entries an included registry adds or removes later do not emit this
     * event. When `ctx.tools` emits it for a registration, inclusion,
     * restriction, or root selection, every listener runs; the listener
     * failures are rethrown together as an `AggregateError`, which fails that
     * contribution, undoes it, and emits this event again; a removal is not
     * undone. Another producer may handle a listener failure differently,
     * for example by logging it. Unfiltered
     * registry notification: scoped listeners receive changes from every scope
     * because a global contribution can affect every agent's next assembly.
     * @mode emit
     */
    'tools/change'(): void
  }
}
