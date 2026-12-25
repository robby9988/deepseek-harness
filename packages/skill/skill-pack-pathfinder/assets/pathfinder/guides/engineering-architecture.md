# Engineering Architecture Guide

Use when committing to module boundaries, state ownership, persistence schemas, or migration plans.

## Core framing

1. Name the invariant that must never break (ordering, durability, isolation, latency, or reversibility).
2. Identify the single owner of each mutable record; reject split-brain writes unless you specify conflict resolution and failure recovery.
3. Map what changes frequently versus what must stay stable, and isolate volatility behind explicit typed interfaces.

## Counterexample check

- What is the smallest input, crash point, or concurrency interleaving that breaks this design?
- Which step is irreversible once shipped (wire format, persisted schema, public package export, user data)?
- If traffic or size grows 10x, which single resource exhausts first (memory, locks, IPC, disk, cold start)?

## Output structure

- **Decision & invariant**: one sentence stating the choice and what it protects.
- **Alternatives rejected**: the runner-up option and the concrete failure mode that ruled it out.
- **Failure & rollback path**: how partial writes, version skew, or dependency loss fail loudly and recover cleanly.
