# Agent Note: A per-send output marker permits an earlier prompt check

Status: implemented

English | [中文](2026-12-06-terminal-prompt-after-readiness.zh.md)

## Problem

The persistent pwsh tool already reuses one shell per agent, but a short command can finish before the terminal backend's next readiness poll. The backend defaults to a 50 ms polling interval and requires that much output silence for its controlled-prompt path. The tool also waits 25 ms between follow-up sends when a send settles without a complete command status. Removing the tool's delay alone does not remove the backend wait.

An output marker identifies where a wrapped command reached its end. It does not establish that the shell finished rendering its next prompt or that the terminal replied to a cursor-position query. Releasing a send at that marker can let the next command's input overtake protocol replies. Persistent shell state and provider-owned cancellation make this an ordering decision, not a timer adjustment.

## Decision

`dsh-tool-pwsh-persistent` exposes `eventDrivenReadiness`, defaulting to `false`. With it enabled, the command wrapper prints a unique READY line after its existing end marker and exit status. The wrapper constructs READY from separate string literals so its echoed source cannot contain the matching line. The tool passes the complete literal as `TerminalSendRequest.promptAfter`; completed command results still end at the existing status marker.

`promptAfter` is an optional data hint. The caller supplies a unique line of 1–128 UTF-16 code units without C0 controls or DEL; the shell backend rejects an invalid marker with `INVALID_PROMPT_ANCHOR` before reserving or writing a send. It matches the whole line, including its terminating newline, and permits ASCII-space padding after the marker. Other backends may ignore the hint. The request adds no public callback, subprocess access, wait reason, tool argument, or durable Session event.

A supporting backend requires the marker and subsequent complete controlled prompt before returning `stdin_read` while the hint remains active. Output arrival can trigger that check without the usual prompt idle fence. An uncorrelated prompt or stdin-wait observation cannot substitute for the requested marker. Callers needing ordinary interactive stdin readiness omit the hint; other backends may ignore it. The owning package references are [terminal](../../../../packages/terminal/terminal/README.md), [terminal-bash](../../../../packages/terminal/terminal-bash/README.md), and [persistent pwsh](../../../../packages/shell/tool-pwsh-persistent/README.md).

## Readiness and operation ownership

The early path requires the marker for the current send and the exact printable tail of the subsequent controlled prompt. Output and prompt state are updated before the check runs. Later printable output invalidates the tail; seeing it once never makes readiness permanent. This preserves the distinction between a prompt followed by command output and a prompt that follows the command's marker, including when both arrive in one chunk.

An unfinished control sequence blocks the early path. The session also retains the active send while its input write, foreground interrupt, or generated terminal-protocol response is pending. The check drains delivered emulator and response work, requires known matching foreground ownership, and rechecks the same active operation after asynchronous work. A stale check cannot release a successor. Successful checks return the existing `stdin_read` reason.

While the hint remains active, missing markers and incomplete or invalidated prompts leave silence inference, absolute timeout, and exit available, but neither ordinary prompt polling nor exact stdin inspection can settle `stdin_read`. Cancellation or an explicit signal request discards the hint and restores ordinary readiness for that send. The persistent pwsh tool does not support interactive stdin: a command that never emits its marker follows silence retries or the command timeout. Tool cancellation still resets the shell; close still awaits provider-owned process cleanup. The per-agent queue continues to serialize commands while separate agents own separate shells.

The hint observes delivered bytes, not future protocol traffic. An empty emulator queue does not mean a partially received escape sequence is complete, and draining current replies does not prove that a new cursor-position request cannot arrive later. The option remains off by default and carries no universal promise that future terminal queries cannot overlap the next send. The [Windows console-host decision](../bug-fix/2026-09-28-pty-bundled-console-host.md) and [prompt-tail grace decision](../bug-fix/2026-09-27-pwsh-prompt-tail-grace.md) retain their independent platform and delayed-output rationale.

<a id="observed-default-path-defect"></a>
## Observed default-path defect

A real Loader run on Linux x64 kernel 6.18.64, Node 24.22.3, PowerShell 7.6.6, and PSReadLine 2.4.5 exposed a failure with the option disabled. This fixture used 10 ms polling and a 20 ms exact-stdin threshold. The large-output call returned `stdin_read` after 1,191 ms, without its END/status or controlled prompt having reached the backend. That elapsed time also exceeded the production 150 ms exact-stdin threshold; increasing the fixture threshold does not establish an output-completion barrier.

| Time from case start | Observed event |
|---|---|
| +2,297 ms | The last received large-output chunk ended at line 12,050. |
| +2,321 ms | The send returned `stdin_read`; replayed prompt evidence remained absent. |
| +2,361 ms | The next command was written and delayed END/status plus controlled-prompt output arrived. |
| +2,373 ms | The next send returned `stdin_read` with the earlier output rather than its requested directory and environment result. |

The trace establishes output interleaving and incorrect result attribution. It does not establish that directory or environment state was lost, or which runtime thread or transport queue caused the delay. The provider's foreground stdin-wait observation does not prove that all prior output has been delivered. Preserving the default interactive partial-return behavior while guaranteeing that no prior tail remains needs stronger evidence than that observation.

The initial real-shell run had one failed default Loader case and four passing cases: the enabled Loader case and three adjacent pwsh backend cases; seven unrelated bash cases were excluded by the name filter. The failure remains evidence against the unchanged default path. The requested-marker path now rejects uncorrelated stdin and prompt evidence; it does not repair the default path or establish native Windows correctness.

## Alternatives considered

**Return as soon as the command's END or READY marker appears.** Rejected: those lines precede later prompt and input-editor work. The marker can anchor a prompt generation, but cannot replace prompt recognition or terminal-protocol draining.

**Remove only the tool's 25 ms delay or lower every backend polling interval.** Rejected as the main optimization: the tool still waits for `startSend().done`, and globally shorter polling increases process-inspection frequency for ordinary terminals. A per-send hint identifies calls that have explicit completion evidence while leaving other consumers' timing choices intact.

**Pass a callback or subscribe directly to subprocess output from the tool.** Rejected: a public callback hides invocation and exception ownership and cannot cross a process boundary. Direct access to the subprocess stream bypasses the terminal service's owner checks and output projection. A literal request field keeps recognition with the backend and follows [G.2](../../../../docs/core-guidelines/general.md#g2).

**Yield one event-loop turn before accepting generic stdin evidence.** Not adopted as a repair for the observed default defect: a scheduling opportunity is not a provider acknowledgement that PTY output has drained, and it cannot exclude later output from another reader or runtime thread. The default readiness semantics remain unchanged; the explicit marker supplies the additional correlation for opted-in sends.

**Prewarm interchangeable shells and reset their directory and environment between calls.** Rejected for this tool: its documented state includes directory, environment, functions, and background jobs across calls. A shared pool cannot preserve exact-agent ownership by resetting a few variables. Owner-specific prewarming is a separate decision because spawning binds the current directory and policy and activates the sandbox-mode fence before the first command.

## Consequences

The optimization removes a polling wait only when the backend has the additional per-send evidence and passes its readiness checks. It makes no latency guarantee and does not hide shell startup. Turning the option off removes the READY wrapper addition and hint without changing the tool's schema or shell-state ownership. Process creation, credential scrubbing, sandbox preparation, and native token lifetime remain owned by their existing providers.

The extra marker is terminal output retained under existing byte and line bounds. The persistent pwsh tool excludes it from completed command results through the existing end-marker extraction. With the option enabled, timeout and shell-exit handling also reuse that extraction when a complete end-marker status is already retained; incomplete partial output has no stronger marker-removal guarantee. The hint does not create a separate prompt section or persistent readiness log.

This decision supplements the [persistent PTY session design](../feature/2026-07-16-persistent-pty-sessions.md). Its default readiness tiers, owner isolation, cleanup rules, and fallback trade-offs remain active; no existing decision record is superseded.

## Verification

The evidence distinguishes output recognition from ownership release. [Deterministic session coverage](../../../../packages/terminal/terminal-bash/tests/prompt-readiness.spec.ts) exercises split markers and prompts, echoed input, prompt invalidation, unfinished control sequences, blocked protocol replies, cancellation during input and signalling, unknown foreground state, stale asynchronous inspections, and silence fallback. A regression using the production 50 ms polling and 150 ms exact-stdin settings rejects uncorrelated input-wait evidence while a hint is active; the earlier hint implementation failed that negative control. The focused run passed 178 tests across five files. [Tool coverage](../../../../packages/shell/tool-pwsh-persistent/tests/tools.spec.ts) checks both configurations and completed-output extraction on deadline expiry. [Real Loader coverage](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts) checks persistent state and ordering through the public API; its observed default failure is retained above.

A later run of the rebuilt final-hint implementation passed both real Loader configurations and the two adjacent state-and-secret-scrubbing cases. The adjacent UTF-8 case failed because it treated the readiness viewport as completed command output. Its assertion was corrected to wait for the same child-generated non-ASCII token in retained scrollback, and that single case then passed. This changes the test's output-completion evidence, not the default backend's readiness semantics. Later passing runs do not invalidate the earlier default-path trace.

Performance evidence records the actual operating system, PowerShell and Node versions, sample counts, command input, cold-start interval, and warm-command interval. Linux PowerShell exercises a POSIX PTY; it does not establish native Windows ConPTY latency or correctness under a particular OpenConsole and PSReadLine combination. Native Windows verification remains owned by the platform test lane and a corresponding real-shell measurement. Neither simulated timers nor Linux results establish the proposed Windows P95 target.

## Measurement design

The [real-shell workload](../../../../benchmarks/pwsh-readiness/README.md) compares the disabled and enabled modes in five pairs of fresh plain-Node workers, alternating pair order. Each worker measures its first tool call, performs untimed directory and environment setup, and measures twenty consecutive calls in the same PowerShell process. An untimed final check verifies the process, terminal session, directory, environment, and command counter. The one hundred warm calls per mode are correlated within five sessions; five cold samples remain exploratory rather than a stable tail-latency estimate.

Each call interval starts immediately before tool execution and ends when its result is available. It includes the enabled mode's extra marker write and normal tool presentation. The twenty-call interval also includes recording each call's timing. A bounded passive observer measures received END/status to terminal settlement, complete prompt tail to terminal settlement, and terminal settlement to the tool result. These are worker observations, not shell-side timestamps; missing or unordered evidence is reported as `null` with observed sample counts. Both modes use the same production metrics hook and observation code.

CPU covers the same worker intervals and excludes the PowerShell child. Peak RSS is the worker's high-water mark through verification, before teardown and JSON serialization; retained heap compares post-GC samples before the cold call and after verification, while the latter still holds the live composition, terminal, metrics, and measurement records. Neither endpoint measures the child process's memory or a steady-state leak. Fixture creation, plugin setup, state checks, and teardown are excluded from command latency.

The calibration reference is the same build with the option disabled. This comparison does not establish the overhead of added default-path checks against a previous release. The suite has no uncalibrated pass/fail timing budget. It exercises real PowerShell with production readiness timings and no synthetic sleep; its `danger-full-access` policy excludes ACL preparation, restricted tokens, and approval waits. Process-pool behavior and event-loop blocking are outside the workload.

### Measured comparison on Linux

One completed suite run on 2026-12-06 used Linux x64 kernel 6.18.64, Node 24.22.3, an AMD EPYC 9V74 reporting an available parallelism of nine, PowerShell 7.6.6, PSReadLine 2.4.5, and a POSIX PTY. The raw samples and summaries in `benchmarks/.dsh-report/pwsh-readiness.jsonl` contain five fresh workers per mode, twenty warm calls per worker, and the alternating pair order described above. Both modes used 50 ms polling, a 150 ms exact-stdin threshold, and the same build.

The table gives nearest-rank P50 / P95 wall time in milliseconds. Diagnostic intervals overlap, and their quantiles must not be summed.

| Interval | Disabled P50 / P95 | Enabled P50 / P95 |
|---|---|---|
| One warm tool call, 100 per mode | 103.543 / 106.033 | 21.169 / 39.471 |
| Twenty-call warm round, 5 per mode | 2,076.696 / 2,115.206 | 443.818 / 517.658 |
| Received END/status to terminal settlement, 100 per mode | 86.367 / 90.503 | 2.490 / 4.255 |
| Complete prompt tail to terminal settlement, 100 per mode | 85.588 / 89.953 | 1.791 / 2.261 |
| Terminal settlement to tool result, 100 per mode | 0.578 / 1.127 | 0.456 / 1.019 |
| First cold tool call, 5 per mode | 620.279 / 778.962 | 567.064 / 604.395 |

All one hundred warm calls in each mode used one terminal send and returned `stdin_read`, with no silence or timeout result. Each of the three diagnostic intervals had valid observations for all one hundred calls per mode. Foreground inspections across the warm calls fell from 300 to 201. The largest worker peak RSS was 76.133 MiB disabled and 76.391 MiB enabled; the median retained-heap difference was 3.566 MiB and 3.599 MiB respectively, under the ownership and GC endpoints above.

For this short-command workload, warm-call P50 fell by 79.56% and P95 by 62.77%. The observed prompt-to-settlement interval locates most of the removed wait in readiness handling. The five cold samples per mode do not support a shell-startup improvement claim. Enabled warm P95 was still 39.471 ms, above the proposed 20 ms target, and no native Windows measurement was made. This is a same-build flag comparison, not a comparison of default-path overhead against the previous release.
