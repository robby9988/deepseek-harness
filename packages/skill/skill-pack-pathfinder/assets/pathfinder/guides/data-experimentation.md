# Data & Experimentation Guide

Use when designing benchmarks, A/B experiments, evaluations, or metric comparisons.

## Design checklist

1. Define the primary decision metric before inspecting results, plus at least one guardrail metric (latency, error rate, cost, regressions).
2. Confirm unit of randomization, independence across samples, and whether warm-up, caching, or ordering effects skew measurements.
3. Check statistical power or repeatability: a tiny noisy win should not be treated as a durable improvement.

## Bias & validity traps

- Inspect variance and tail distributions (p95/p99, worst-case slice), not only the mean.
- Keep baselines identical except for the single change under test; record exact versions, seeds, and commands.
- Watch for proxy gaming where the benchmark improves while the underlying user task does not.

## Reporting

- State exact sample size, variance or observed range, test environment, and any unmeasured slices.
- Label results as measured, statically inferred, or unverified.
