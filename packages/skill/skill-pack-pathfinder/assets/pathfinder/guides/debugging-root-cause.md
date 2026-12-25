# Debugging & Root Cause Guide

Use when diagnosing crashes, regressions, nondeterministic tests, or mismatched results.

## Investigation loop

1. Pin the exact failing observation (command, input, timestamp, exit code, expected vs actual). Do not theorize from memory.
2. Separate reproduction from diagnosis: shrink the case to the smallest deterministic sequence before editing code.
3. List two or more competing hypotheses that each predict a distinct observable outcome, then run the cheapest discriminating check.

## Common blind spots

- Assuming the newest commit caused the symptom without checking environment, cached build outputs, or stale lockfiles.
- Fixing the visible surface (retries, timeouts, fallback defaults) when the root cause is an ordering, ownership, or state-lifetime bug.
- Stopping at the first plausible story without verifying that reverting only the suspected cause eliminates the failure.

## Exit criteria

- State the causal chain from trigger to symptom with verified evidence.
- Distinguish verified observations from untested assumptions.
- Add a regression test or gate that fails without the fix and passes with it.
