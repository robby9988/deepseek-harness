# Local file read cache benchmarks

English | [中文](README.zh.md)

## Summary

This suite compares repeated local text reads with `readCache` disabled and enabled in the same build. Three provider workloads expose the cost of reading and decoding different file sizes; a real `read` tool workload includes registry execution, path resolution, schema checks, and result rendering. Every worker uses synthetic files in a private directory, with no model or network service.

## Run

From the repository root, build with `node node_modules/pnpm/bin/pnpm.cjs run build:bench`, then run `node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts --no-file-parallelism --maxWorkers=1 benchmarks/fs-read-cache/fs-read-cache.bench.ts`. The standard benchmark runner places this suite in its serial phase. Keep other builds, tests, and benchmarks idle while collecting comparison data.

Each workload runs five pairs of fresh plain-Node workers, alternating `off/on` and `on/off`. The worker asserts that production imports resolve to built `lib` entries. Both configurations use the same fixed cache limits and observations; only `readCache` changes. The default single-invocation report phase clears `benchmarks/.dsh-report` at startup, so preserve earlier reports before running another invocation.

Raw successful samples and failed-worker outcomes are appended to `benchmarks/.dsh-report/fs-read-cache.jsonl`. Summaries include environment, sample counts, nearest-rank P50/P95, CPU observations, memory, and enabled/disabled latency ratios. The shared HTML report contains the timed endpoints and peak RSS. Five cache-cold samples and fifty correlated warm calls per mode and workload are exploratory measurements; there is no timing pass/fail threshold.

## Workload

| Workload | Production entry | Payload | Reads per worker |
|---|---|---|---|
| `provider-4k` | `ctx.fs.readText()` on an already resolved target | 4 KiB | One cache-cold, then ten warm |
| `provider-64k` | `ctx.fs.readText()` on an already resolved target | 64 KiB | One cache-cold, then ten warm |
| `provider-1m` | `ctx.fs.readText()` on an already resolved target | 1 MiB | One cache-cold, then ten warm |
| `tool-16k` | `ctx.tools.execute()` through the native `read` tool | 16 KiB, 256 lines | One cache-cold, then ten warm |

Each ASCII fixture has sixty-three content characters and one newline per line. The worker creates it before timing and retains an expected string for validation in both configurations. The cache uses the provider defaults: 64 MiB of conservative UTF-16 text charges, a 2 MiB admission limit per raw file, and 1,024 entries. These samples exercise a single eligible stable file; they do not measure eviction or concurrent readers.

Every measured result is compared with the expected content after its timer ends. The worker then replaces the file with different content of the same length through a private staging file and rename, and verifies a new read observes the replacement. Mutation and validation are outside reported read intervals. The real tool enables `tools/metrics` and attaches the same listener in both modes; provider calls have no tool phases.

## Measurements

An individual interval starts immediately before the production read and ends when the returned text or single tool result is available. Process CPU covers the same interval. `warmCallSum` adds the ten individual intervals; it excludes equality checks and scheduling between calls and is not a continuously timed batch. Raw real-tool records retain the six [pipeline metrics phases](../../packages/core/tools/README.md); independent phase quantiles cannot be added.

The baseline memory observation follows fixture creation and plugin setup with explicit GC. The second follows all measured reads with explicit GC while the composition, cache, expected fixture string, final result, metrics, and measurement records remain reachable. Only the final consumer result is retained, avoiding ten artificial full-file copies. Reports keep absolute heap, external, and array-buffer observations plus their signed deltas; external already includes array buffers, so the counters must not be added.

Peak RSS is the Node worker's high-water mark from startup through the second GC, sampled before replacement verification, provider disposal, and JSON output. It includes imports, setup, and intermediate validation. The expected 1 MiB string is part of both memory baselines. These endpoints describe live caller and provider state, not a steady-state leak test.

## Interpretation

A cache-cold read means an empty provider cache in a fresh worker. The operating system's page cache is not cleared. A hit still pays the provider's permission and version checks; it is not zero filesystem I/O. The small-file and first-read observations remain visible because metadata verification can exceed the saved decoding cost. Provider latency is not a substitute for end-to-end tool latency.

Both modes run one current build; the disabled mode does not establish zero overhead against an older revision. Compare on the same OS, filesystem, CPU, and Node runtime. Linux measurements do not establish Windows storage or latency targets. The [filesystem provider reference](../../packages/fs/fs-local/README.md) owns cache admission, invalidation, and permission semantics.

The [read-cache decision record](../../.agents/notes/implemented/architecture/2026-12-06-local-text-read-cache.md) owns the deployment choice and required correctness evidence.
