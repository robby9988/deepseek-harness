# Local subprocess spill benchmarks

English | [中文](README.zh.md)

## Summary

This suite compares local subprocess output collection with `asyncSpill` disabled and enabled in the same build. A real Node child emits twenty MiB into the production provider, which retains a bounded tail and a complete spill file. Reports separate child startup from output transfer and include event-loop observations, worker CPU, and memory. No model, network service, or paced producer simulates the work.

## Run

From the repository root, build with `node node_modules/pnpm/bin/pnpm.cjs run build:bench`, then run `node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts --no-file-parallelism --maxWorkers=1 benchmarks/subprocess-spill/subprocess-spill.bench.ts`. The standard runner places this file in its serial phase. Collect samples while other builds, tests, and benchmarks are idle.

Five fresh-worker pairs alternate `off/on` and `on/off`. Production package imports must resolve to built `lib` entries under plain Node. Both modes run the same observations and fixed collection settings; only the local provider's `asyncSpill` flag changes. Each parent-owned temporary directory contains one worker's complete spill and is removed after worker exit, including failure paths.

Raw successful samples and failed-worker outcomes are appended to `benchmarks/.dsh-report/subprocess-spill.jsonl`; summaries and enabled/disabled transfer ratios follow them. The shared HTML report includes startup, transfer, and peak RSS. The default single-invocation report phase clears that report directory at startup, so preserve earlier evidence before another invocation. P50/P95 use nearest rank; with five samples per mode, P95 is the slowest observation. No timing threshold is enforced.

## Workload

The child writes `READY` to stderr and waits for `GO` and EOF on stdin. It then emits exactly twenty MiB in sixteen-KiB application writes, respecting stdout backpressure. Each chunk has a unique decimal prefix and fixed ASCII content. The operating system may combine or split those writes before the provider reads them. The provider retains a sixty-four-KiB tail, allows a forty-MiB full spill, and uses a sixty-four-KiB `asyncSpillBufferBytes` setting.

The local subprocess provider chooses its normal platform containment path. The benchmark changes only the spill directory to its private fixture directory. It does not force a test backend, change public subprocess requests, or measure the SSH helper. A worker-owned thirty-second cancellation deadline leaves cleanup time before the parent's sixty-second deadline. Cleanup terminates any remaining managed work, awaits `waitForExit`, and disposes the composition; the parent's hard timeout alone is not proof that a child tree has stopped.

After timing and memory observations, the worker checks the exit facts, exact byte count, bounded tail, file length, and full SHA-256 digest. Expected bytes are generated one chunk at a time, and the spill digest uses a bounded read stream. Validation never reads the complete twenty-MiB file into one string or buffer.

## Measurements

| Interval | Start | End |
|---|---|---|
| Startup | Immediately before `ctx.subprocess.spawn()` | The parent receives the complete `READY` message |
| Transfer | Immediately before sending `GO` and closing stdin | `running.done` resolves and the bounded tail is available through `readFrom(0)` |

The transfer interval includes real child emission, operating-system pipe transport, provider collection, spill completion, and bounded tail decoding. Process CPU covers the same interval and excludes child CPU. Fixture creation, plugin setup, timer arming, digest validation, explicit GC, and cleanup are outside both intervals. Neither mode calls `fsync`, so completion means collected output and a closed spill file, not durable storage flush.

`monitorEventLoopDelay` runs at one-millisecond resolution. Arming and the final queued-timer drain each occur outside the timed transfer; raw observations retain histogram sample count, P50, P95, and maximum. Event-loop utilization covers the transfer interval only. Histogram values describe scheduling delay, including host contention and GC; they do not prove an absolute upper bound on an individual callback's blocking time.

Memory reports keep post-GC heap, external, and array-buffer observations from before spawn and after transfer, plus their signed differences. The composition, subprocess handle and collectors, bounded result, and measurement records remain referenced at the second observation. External memory includes array buffers. A five-millisecond observer also records allocation maxima during transfer; these are sampled values, and delayed callbacks can miss transient peaks.

Peak RSS is the Node worker's high-water mark from startup through post-transfer GC, sampled before full-file hashing, provider disposal, and JSON output. It includes imports, setup, and the live result, and excludes the producer child's memory. Retained deltas describe live endpoint state rather than a leak rate. Validation allocations are outside these reported memory endpoints.

## Interpretation

The existing synchronous path already retains a bounded tail and complete spill. This comparison measures the asynchronous write and backpressure tradeoff, including any throughput or CPU cost. Same-build off/on data does not establish zero overhead against an older default implementation. Results depend on the host filesystem and operating-system caches; Linux results do not establish native Windows performance.

The [local subprocess reference](../../packages/subprocess/subprocess-local/README.md) owns containment, spill failure, cancellation, and completion semantics. The fixed workload does not measure disk-full behavior, spill-cap exhaustion, stderr flood, concurrent children, or SSH transport.

The [asynchronous spill decision record](../../.agents/notes/implemented/architecture/2026-12-06-asynchronous-subprocess-spill.md) owns the deployment choice and required correctness evidence.
