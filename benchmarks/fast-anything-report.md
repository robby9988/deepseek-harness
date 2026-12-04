# ⚡ deepseek-harness: 3.1× faster

Measured 2026-12-04 on Intel(R) Xeon(R) Platinum 8481C (2 logical CPUs), Linux x86_64.

`node benchmarks/fs-patch-bench.mjs` went from **372ms** to **123ms** (median of 5 rounds, each running the original twice and Rust once in rotated order; middle half of the rounds 3.0–3.2×).

- CPU time 3.4×: **433ms** → **128ms** (user + system, the app and the processes it waits for)
- A/A control, the original against itself in the same rounds: -2.9% (middle half -7.1% to -0.5%); the Rust ports' change is clearly beyond that

![fast-anything report](fast-anything-report.svg)

| function | per call | checked against |
|---|---|---|
| `packages.fs.fs-patch.lib.index.applyHunks` | **4.3×** (2.5ms → 586.2µs) | 357/357 replay cases, 125 recorded real calls |

## How the ports were chosen

The last scan profiled `node benchmarks/fs-patch-bench.mjs`, which took **352ms** under the profiler. Shares are of that profiled run (`total` includes callees; `self` is the function's own body). They are not direct ratios: the profiler slows some code more than the rest, so a share isn't the part of the original's time a port can save.

| # | function | total | self | calls | outcome |
|---|---|---|---|---|---|
| 1 | `packages.fs.fs-patch.lib.index.applyHunks` | 81.4% | 18.1% | - | ported and enabled |
| 2 | `packages.fs.fs-patch.lib.index.trimWhitespace` | 28.1% | 13.6% | - | portable, not ported |
| 3 | `packages.fs.fs-patch.lib.index.normalizePunctuation` | 17.4% | 7.4% | - | portable, not ported |
| 4 | `packages.fs.fs-patch.lib.index.seekSequence` | 63.3% | 8.1% | - | covered by packages.fs.fs-patch.lib.index.applyHunks |
| 5 | `benchmarks/fs-patch-bench.mjs:buildWorkloads` | 0.8% | 0.2% | - | lives in the entry script, which runs on import: put its main code under if (import.meta.main) (or require.main === module) |
| 6 | `benchmarks/fs-patch-bench.mjs:makeLargeSource` | 0.7% | 0.7% | - | lives in the entry script, which runs on import: put its main code under if (import.meta.main) (or require.main === module) |

The original code stays in place: set `FAST_ANYTHING_DISABLE=1` to run it, or `fast-anything disable <id>` to remove the switch.

<sub>Made with [fast-anything](https://github.com/EL4CTEO/fast-anything)</sub>
