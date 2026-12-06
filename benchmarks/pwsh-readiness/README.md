# Persistent PowerShell readiness benchmarks

English | [中文](README.zh.md)

## Summary

This suite compares real persistent PowerShell tool calls with `eventDrivenReadiness` disabled and enabled. It separates the first call's shell creation from twenty sequential calls in one initialized shell. The native tool registry, local PTY provider, and terminal backend are production implementations; the workload uses private synthetic state and no model or network service.

## Run

From the repository root, build with `pnpm run build:bench`, then run `pnpm exec vitest run --config vitest.bench.config.ts benchmarks/pwsh-readiness/pwsh-readiness.bench.ts`. PowerShell uses the executor's normal executable resolution. Set `DSH_BENCH_PWSH_PATH` to an explicit executable path when comparing a private installation; this variable selects the executable only. A missing executable produces an explicit skipped report. Startup or command failures fail the case.

The suite runs five pairs of fresh plain-Node workers. Pair order alternates `off/on` and `on/off`, yielding five sessions and one hundred measured warm calls per configuration. The standard suite runner runs this file in its serial phase. Compare on the same idle machine with the same PowerShell, PSReadLine, Node version, and terminal settings.

Every worker result is appended to `benchmarks/.dsh-report/pwsh-readiness.jsonl` before aggregate reporting. The JSONL also contains per-configuration summaries and enabled/disabled latency ratios. The shared HTML report includes cold, warm, twenty-call, and observed readiness timings plus peak RSS. P50 and P95 use nearest rank; five cold samples and correlated calls within each warm session remain exploratory observations, with no timing pass/fail threshold.

## Workload

Each worker mounts the real `pwsh` tool, native registry, terminal service, local subprocess provider, and PowerShell PTY backend. The sandbox policy is `danger-full-access`; ACL setup and restricted tokens are outside this measurement. `tools/metrics` is enabled in both configurations, with the same metrics listener and passive output observer.

The first timed command prints `ready` and includes persistent shell creation and startup readiness. An untimed setup call changes into a private nested directory, sets an environment sentinel, and initializes a global counter. Twenty timed calls increment that counter and print `ready`. A final untimed call verifies the count, directory, environment, and shell PID; the registry's session identity and terminal PID must also remain unchanged. No sleep or paced producer simulates command work.

Terminal readiness settings retain the production defaults: a 50 ms polling interval, 150 ms exact-probe delay, 3,000 ms silence bound, 500 ms handoff grace, and zero prompt-tail grace. The shell and tool cold-start bounds are 300 seconds, and provider cleanup grace is one second. A worker-owned 330-second cancellation deadline leaves cleanup time before the parent's 360-second deadline. Executable lookup, imports, plugin setup, fixture creation, state checks, and teardown are outside the cold and warm timing intervals.

## Measurements

| Reported interval | Start | End |
|---|---|---|
| Cold or individual warm call | Immediately before `ctx.tools.execute()` | The single tool result is available |
| Twenty-call interval | Before the first warm call | After the twentieth call's timing record |
| End-to-terminal | Observer receives and sanitizes this call's complete end/status line | The last `startSend().done` resolves |
| Prompt-to-terminal | Observer receives the complete controlled prompt tail after that end/status line | The last `startSend().done` resolves |
| Terminal-to-tool | The last `startSend().done` resolves | The single tool result is available |

The output observer retains at most 4,096 text characters and uses the production sanitizer through a private compiled adapter. Its timestamps describe received output evidence, not an additional readiness authority. Missing or unordered observations are `null`, and aggregates include their observed sample count. The observer also counts sends, readiness reasons, and foreground inspections; it does not change commands, output, or settlement. Both configurations pay the same observation code's cost.

Raw call records retain the six pipeline phases from [the tools metrics event](../../packages/core/tools/README.md). Their independent quantiles cannot be added. Every reported interval carries worker CPU over the same interval; PowerShell child CPU is excluded. Peak RSS is the Node worker's high-water mark from process startup through the explicit GC after verification, sampled before provider disposal and JSON reporting; it includes imports and setup but excludes the PowerShell process. Retained heap is the post-GC difference from before the cold call to after verification while the composition, live terminal, metrics, and measurement records remain referenced. Tool result objects are no longer needed after verification and may be collected. This is not a steady-state leak measurement.

## Interpretation

The cold interval is a new PowerShell process, not a cleared operating-system cache. The enabled/disabled ratios include the feature's marker-writing cost and normal tool presentation. The report records OS, architecture, CPU, Node, executable, PowerShell, PSReadLine, and PTY mode. Linux results exercise actual PowerShell over a POSIX PTY; native Windows results are required to evaluate ConPTY and Windows latency targets. This suite does not measure ACL caching, process pools, or main-thread blocking.

The [readiness decision record](../../.agents/notes/implemented/architecture/2026-12-06-terminal-prompt-after-readiness.md) owns the completion conditions and their verification limits.
