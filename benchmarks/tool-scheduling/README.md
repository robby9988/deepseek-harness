# Tool scheduling benchmarks

English | [中文](README.zh.md)

These observations measure the production native tool scheduler with fixed synthetic file capabilities and the shipped `glob` tool. They do not measure model generation, network latency, cross-Agent sharing, or early stream execution. The synthetic file tools explicitly declare known resources; their results do not establish that every shipped filesystem tool can safely adopt the same declarations. The separate `glob-duplicate` case covers real directory preparation, ripgrep acquisition, and per-call rendering.

## Run and compare

Build with `pnpm run build:bench`, then run `pnpm exec vitest run --config vitest.bench.config.ts benchmarks/tool-scheduling/tool-scheduling.bench.ts`. The suite runner places this file in its serial phase. Each case uses five fresh plain-Node workers per mode, alternating forward and reverse mode order. The default mode omits both flags; the enabled mode sets `resourceScheduling` and `singleflight`. Both omit metrics observers. No uncalibrated latency threshold determines success.

An optional `DSH_TOOL_SCHEDULING_PARENT_WORKER` names the absolute path to the same compiled worker in a separately built parent checkout. That checkout needs its own workspace links and built runtime exports: sharing candidate links would invalidate the baseline. The extra arm runs only default configuration. Without it, the report explicitly records that default overhead against the parent was not measured. Every sample includes the worker hash, the tools and fs-search packages' runtime-chunk hashes, and resolved production entry paths. The parent and candidate must use the same compiled worker and unchanged workload; compare their dependency graphs before interpreting the results.

## Measured paths

| Scenario | Timed work |
|---|---|
| `noop` | 100 sequential fixed-result calls through `ctx.tools.execute()` |
| `mixed-seven` | One batch of five reads on distinct 64 KiB files followed by two writes to other files |
| `duplicate-read` | One batch of ten equal 64 KiB reads, with each caller preparing independently when enabled |
| `glob-duplicate` | Ten equal calls to the shipped `glob`, searching a fixed 100-file tree through real filesystem, working-directory, and subprocess providers |

Each worker creates private files before timing. The interval includes dispatch, policy, schema validation, rendering, and ordered completion, ending after the batch promise settles. File creation, independent content verification, module loading, forced GC, and disposal are outside the interval. Real asynchronous reads and subprocesses supply overlap; there are no artificial waits. A fast acquisition may settle before every caller joins, so acquisition counts are reported rather than forced to one. The glob case creates a real idle Agent outside timing and makes no model request.

The synthetic capabilities count their own acquisition calls. The timed glob path has no measurement wrappers; after all timing and memory endpoints, a separate validation batch counts directory checks and subprocess spawns while verifying the same complete file set. Those validation counts do not describe the timed batch. Every caller must still check its directory independently.

## Interpret the report

`tool-scheduling.jsonl` retains every worker outcome, including failures, and nearest-rank P50/P95 summaries; five samples make P95 the maximum and do not establish stable tail latency. CPU covers the same interval as wall time but excludes ripgrep child CPU. Peak RSS covers the entire worker before independent verification, including module loading and setup; child-process memory is excluded. Retained-memory deltas compare forced-GC endpoints while the same service owner, fixture inputs, and final batch results remain reachable. They are not a bound on scheduler-only memory; RSS sampling and GC do not identify every allocation's owner. External memory already includes ArrayBuffer backing stores.

The files were just created, so reads are not cold-disk measurements. Small workloads on shared hosts may show substantial variation. Both flags change together, so the enabled arm does not isolate either feature's individual cost. Neither enabling both flags nor reducing acquisitions proves an end-to-end speedup. Inspect each arm's latency, CPU, and memory together, and preserve unfavorable samples.
