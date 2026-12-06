# Agent Note: Tool execution timing and observational baselines

Status: implemented

English | [中文](2026-12-06-tool-execution-baseline.zh.md)

## Problem

Tool latency includes policy waits, execution, output processing, and ordered result settlement. Timing only a tool body cannot distinguish these costs or establish whether process warming, caching, and scheduling changes improve the complete call. The [backend-continuation baseline](2026-09-06-backend-continuation-performance.md) measures larger model-and-tool workflows; it does not isolate this attribution or the cost of enabling diagnostics.

## Decision

The tools service exposes opt-in, scoped `tools/metrics` events with frozen call identity, outcome, and elapsed phase durations. `executionMetrics` defaults to `false`; a disabled pipeline creates no timing spans and reads no timing clock. The payload excludes arguments, result values, and credentials, and is neither model-visible nor persisted in Sessions. Observer failures do not change execution outcomes. The [package reference](../../../../packages/core/tools/README.md#execution-metrics) owns the phase definitions and consumer behavior.

The pipeline measures its existing preparation, policy, dispatch, finalization, and settlement-wait intervals using a monotonic clock. Nested output processing is removed from the enclosing interval so phases partition each call's elapsed time. Timing ends before result and metric observers. Preparation includes argument snapshots, but tool-owned input validation runs inside dispatch. Providers and policy plugins own environment preparation and spill; the pipeline has no common start/end point for either. The measurements therefore do not label preparation as `validate` or report invented `envPrepare` and `spillAndPresent` durations. Calls skipped before preparation have no timing span.

The [tool execution suite](../../../../benchmarks/tool-execution/README.md) exercises production package exports under compiled plain Node. Each scenario uses 20 fresh worker processes with private synthetic fixtures. Process startup and plugin setup precede the timed operation. No model adapter, network service, user workspace, or persistent Session supplies workload input.

## Workloads and timing endpoints

| Scenario | Workload and endpoint |
|---|---|
| `noop-off`, `noop-on` | 100 sequential fixed-result calls through the native registry, from the first call to the last settled result; the same metric observer is attached in both variants. |
| `read-ten` | Ten sequential production `read` calls against one 16 KiB UTF-8 file with 256 lines, through final result settlement. |
| `mixed-seven` | Five production reads on distinct files followed by two writes, through the existing scheduler with a parallel limit of five and final settlement of all seven calls. |
| `pwsh-cold` | One empty PowerShell command through the local shell and subprocess providers, from request resolution to result settlement. |
| `stdout-spill` | A managed Node child emits 10 MiB in 16 KiB writes; timing includes child startup, collection, complete spill, and the final read of the retained 64 KiB tail. |

The filesystem cases omit an Agent and observation-policy plugin. Reads use existing parallel classification; each write remains an exclusive barrier. Fixture creation, independent write readback, spill-file length checks, and teardown are outside the timed interval; lightweight successful-call checks remain inside. PowerShell executable lookup is outside timing, and an unavailable executable produces an explicit skipped report. The shell case excludes ACL sandboxing and persistent-terminal readiness. The stdout case uses the existing production collector rather than introducing a new spill algorithm or exercising the model-facing spill policy.

The parent owns private roots and removes them after worker exit, including failures. Workers await plugin disposal before returning a report. An operation has a 30-second cancellation deadline; the parent bounds its worker to 60 seconds. Fresh-process isolation does not evict operating-system filesystem caches.

## Memory and statistics

Each report retains raw samples, platform, architecture, Node/V8 versions, CPU model, and available parallelism. Wall-time P50 and P95 use nearest ranks: the tenth and nineteenth ordered samples. Per-call no-op values divide the 100-call interval by 100; workload time divided by call count is an arithmetic mean, not a distribution of individual concurrent-call latency. Phase quantiles use individual metric records and cannot be added to reconstruct a total quantile. Cases that bypass the tool pipeline report phase measurements as `null` rather than zero.

CPU time covers the measured interval for the worker only; it excludes spawned processes. Peak RSS includes module loading and setup. Retained heap is the difference after forced GC before and after the operation, with the composition and collected metric records still live. It measures neither a steady-state leak nor total memory of the process tree. Wall time and CPU time do not establish the maximum event-loop stall.

## Calibration

The suite records observational baselines without timing pass/fail budgets. Twenty samples provide an initial comparison, not a stable tail-latency estimate. Raw observations remain attributable to their host and runtime; a comparison uses the same workload, machine, filesystem, Node version, and sampling procedure. Numerical optimization targets do not become regression thresholds without reference-machine evidence and repeated measurements. Linux filesystem or subprocess results do not validate Windows ACL, Job Object, persistent PowerShell, or process-pool targets.

### Initial Linux observations

The initial suite run on 2026-12-06 uses Linux x64, Node 24.22.3, V8 13.6.233.17-node.63, and an AMD EPYC 9V74 80-Core Processor reporting available parallelism of 9. Each measured scenario has 20 fresh-process samples. The following milliseconds cover the complete workload in each sample, not one call; PowerShell is unavailable on this host and has no measured sample.

| Scenario | Calls or operations per sample | P50 (ms) | P95 (ms) |
|---|---:|---:|---:|
| `noop-off` | 100 calls | 24.002 | 28.577 |
| `noop-on` | 100 calls | 26.622 | 28.775 |
| `read-ten` | 10 reads | 57.741 | 94.481 |
| `mixed-seven` | 5 reads + 2 writes | 41.435 | 120.410 |
| `pwsh-cold` | Skipped: executable unavailable | — | — |
| `stdout-spill` | One 10 MiB output | 77.577 | 119.003 |

The phase table pools individual call records across the 20 workers: 2,000 records for `noop-on`, 200 for `read-ten`, and 140 mixed read/write records for `mixed-seven`. Every cell is P50 / P95 in milliseconds. Phase quantiles cannot be added, and these individual-call totals are distinct from the complete-workload times above.

| Phase | `noop-on` | `read-ten` | `mixed-seven` |
|---|---:|---:|---:|
| `prepare` | 0.034993 / 0.083796 | 0.064167 / 0.411027 | 0.078758 / 0.442205 |
| `policy` | 0.024828 / 0.066851 | 0.067512 / 0.213611 | 0.076286 / 0.300532 |
| `dispatch` | 0.030826 / 0.073831 | 0.916608 / 2.794961 | 12.318566 / 35.443417 |
| `finalize` | 0.027071 / 0.075385 | 2.860068 / 11.085828 | 4.423475 / 9.594094 |
| `settlementWait` | 0.002234 / 0.006960 | 0.008483 / 0.138758 | 0.018098 / 8.694653 |
| `total` | 0.127612 / 0.275915 | 3.822684 / 13.729300 | 19.008146 / 74.238229 |

For this repeated 16 KiB read fixture, finalization has a higher median than dispatch: 2.860068 ms against 0.916608 ms. That observation identifies output processing as an investigation target for this synthetic workload; it does not establish a general filesystem bottleneck or an optimization benefit. The suite's enabled/disabled no-op comparison includes the cost of collecting metric records in its observer.

### Disabled-path source comparison

A separate experiment compares the tools source snapshot from before this PR with the changed source under default, disabled diagnostics. Its manifest records the exact baseline revision and source-file hashes. Both snapshots are bundled with esbuild 0.28.1 using the same `es2024` target, ESM splitting, external package imports, and shared built dependencies. This compiler-matched package comparison is distinct from the suite's normal benchmark build; its absolute times are compared within this experiment.

The experiment uses the same Linux environment and 20 alternating AB/BA pairs, totaling 40 fresh processes. Every process runs 100 sequential no-op calls with one attached, untriggered metric observer. Imports, setup, GC, and teardown are outside wall time. The following values are milliseconds per complete 100-call sample.

| Source variant | P50 (ms) | P95 (ms) |
|---|---:|---:|
| Before this PR | 22.149 | 29.640 |
| Changed source, diagnostics disabled | 23.252 | 28.791 |

The median paired difference, changed source minus baseline, is +0.211777 ms per 100 calls. The difference between the two separate P50 values is +1.102437 ms; it is a different statistic. The measurements do not establish zero disabled-path overhead, a proven speedup, or a Windows performance result. They retain an observed cost and sampling variation for later comparisons without introducing a regression budget.

## Alternatives considered

**Reuse only the backend-continuation benchmark.** Its larger workflows remain useful, but their model, history, and persistence work cannot isolate the incremental cost of tool diagnostics or the selected shell and output operations. This suite supplements that baseline without superseding its decision.

**Wrap only `tools/execute`.** A dispatch wrapper misses preparation, approvals, post-execute policy, final output processing, and ordered settlement. Measuring the shared pipeline preserves those distinct costs.

**Apply the proposed phase labels before providers expose timers.** `validate`, `envPrepare`, and `spillAndPresent` imply boundaries the current implementation does not provide. Actual pipeline intervals preserve attribution without presenting unmeasured work as zero.

**Enable diagnostics by default or persist them in Sessions.** Both would add cost to ordinary calls, and Session persistence would expand durable data for diagnostic-only information. An opt-in process-local event leaves retention and export to its consumer.

**Assert optimization targets in the first baseline.** Uncalibrated limits confuse an aspirational result with a measured regression. Endpoint checks reject skipped or incomplete workloads while timing remains observational.

## Consequences

The implementation establishes comparable measurements without changing tool scheduling, policy, cancellation, process reuse, or output retention. [Focused tests](../../../../packages/core/tools/tests/execution-metrics.spec.ts) cover disabled-clock behavior, phase accounting, errors and cancellation, immutable scoped observations, observer failure containment, ordered settlement, and unchanged durable events. The suite adds up to 120 measured workers; a missing PowerShell executable reduces measured coverage explicitly. It does not measure model latency, MCP connection or discovery, sandbox provisioning, persistent-shell polling, maximum main-thread blocking, or the benefit of unimplemented caches and resource locks.
