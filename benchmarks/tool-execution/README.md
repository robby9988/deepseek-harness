# Tool execution baselines

English | [中文](README.zh.md)

## Summary

These observational benchmarks measure the native tool registry, local filesystem tools, cold PowerShell execution, and subprocess output collection. They use synthetic inputs, production package exports, and a fresh plain-Node child for every sample. They do not call a model or network service.

## Run

Build with `pnpm run build:bench`, then run `pnpm exec vitest run --config vitest.bench.config.ts benchmarks/tool-execution/tool-execution.bench.ts` from the repository root. Run comparisons on the same idle machine with the same Node version and filesystem. The existing benchmark glob discovers this suite; no separate configuration is needed. The standard suite runner places this file in its serial phase so other benchmark files do not overlap these short-call and cold-start samples.

Each scenario runs 20 fresh-process samples. The runner prints nearest-rank P50 and P95, retains all samples in `benchmarks/.dsh-report/tool-execution.jsonl`, and adds whole-scenario timings and peak RSS to the shared HTML report. P95 is the nineteenth ordered sample, so it is an exploratory baseline rather than a stable tail-latency estimate. There are no timing pass/fail thresholds until reference-machine measurements support calibration. Missing PowerShell produces an explicit skipped case and report record.

## Measurements

| Scenario | Timed work | Exclusions |
|---|---|---|
| `noop-off`, `noop-on` | 100 sequential fixed-result calls through `ctx.tools.execute()`, with metrics disabled or enabled | Module loading and plugin setup |
| `read-ten` | Ten sequential `read` calls against one 16 KiB UTF-8 file with 256 lines | Fixture creation; no OS cache eviction |
| `mixed-seven` | Five `read` calls on distinct files followed by two `write` calls, through the existing scheduler with a parallel limit of five | Fixture creation and independent verification of written bytes |
| `pwsh-cold` | One empty command through `PwshLocalExecutor`, from request resolution to result settlement | Executable lookup, ACL sandboxing, persistent terminal readiness |
| `stdout-spill` | Node child startup, ten MiB of stdout in 16 KiB writes, bounded collection, spill completion, and final tail read | Verification of spill-file length; no model-visible spill policy |

The filesystem cases mount the real local provider and tool definitions without an Agent or observation-policy plugin. Writes create new private fixture files. The current scheduler runs the reads concurrently and treats each write as an exclusive call; this suite does not simulate resource locks or claim that they exist. The stdout case retains 64 KiB in memory and requires a complete ten MiB spill file through the production subprocess collector.

`noop-off` and `noop-on` have the same observer attached; only `executionMetrics` changes. Their per-call values divide each 100-call interval by 100, while `read-ten` and `mixed-seven` report complete workloads. The latter's per-call arithmetic mean is not an individual-call latency because reads overlap. Per-call phase quantiles come directly from `tools/metrics`; phase quantiles must not be added together. Shell and subprocess cases have no pipeline metrics, recorded as `null` rather than zero. [The tools package](../../packages/core/tools/README.md) defines each measured phase.

CPU time covers the same interval as wall time and measures only the worker, excluding its child processes. Peak RSS includes module loading and setup. Retained heap is the difference after forced GC with the composition and collected metrics still live; it is not a leak test or a long-running steady-state estimate. The parent owns each `mkdtemp` root and removes it after worker exit, including failures; the worker awaits plugin disposal before reporting completion. Workers have a 60-second outer deadline and operations a 30-second cancellation deadline.

## Interpretation

PowerShell results are specific to the reported executable, platform, and hardware. Linux filesystem and stdout samples do not verify Windows ACL, Job Object, or persistent-session targets. Reported wall time includes scheduler waits and filesystem latency; it is not a measurement of maximum main-thread blocking. This baseline deliberately preserves those distinctions before process warming, caching, or asynchronous spill changes are evaluated.
