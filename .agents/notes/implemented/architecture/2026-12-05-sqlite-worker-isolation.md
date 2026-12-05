# Agent Note: SQLite execution in an owned worker

Status: implemented

English | [中文](2026-12-05-sqlite-worker-isolation.zh.md)

## Problem

SQLite's synchronous JavaScript API can hold its calling thread while it waits for another writer, upgrades a database or commits events. When that thread also runs the Host, a storage lock delays cancellation, timers and unrelated Sessions. The existing event-row transactions, writer leases and JSONL takeover already define durability; changing those mechanisms along with execution ownership would make a scheduling improvement harder to verify.

## Decision

Each used SQLite provider owns one lazy Node worker. The worker runs the existing persistence implementation, including SQLite connections, logical handles, native leases, JSONL takeover, routing publication, built-in derivations and cold archives. The Host keeps the public `SessionPersistence` service and references to worker-owned handles. A validated private protocol transfers logical operations and detached results; it preserves persistence error names, machine codes, Session identities and nested cleanup failures.

Live event snapshots remain owned by the Host until the worker acknowledges admission. One transport batch of at most 256 events per handle is in flight. A provider-wide budget counts all waiting and in-flight live snapshots: at most 4,096 records and 64 MiB of serialized JSON. Exceeding either limit permanently refuses further live admission with `SESSION_STORAGE_FAILED`. Accepted records still drain, and flush, close and disposal report the admission failure. A capacity failure cannot become a successful checkpoint for an incomplete Session.

Cancellation uses an atomic shared flag and abort messages. Existing synchronous cancellation checkpoints poll the flag through a native `AbortSignal`, so work queued behind a native SQLite wait observes cancellation before it starts. An admitted synchronous transaction completes before its outcome is acknowledged. A handle close drains Host admission and the worker's pending writes before closing admission and releasing its lease. Service flush joins handles already closing, preserving the rule that closing an unused empty Session does not materialize it.

Provider disposal first stops legacy imports waiting for another writer, forwards accepted Host snapshots, closes storage and joins the worker's exit. An unexpected worker loss makes the provider unusable with `SESSION_STORAGE_UNKNOWN`; pending writes may have committed. It never starts a replacement worker automatically. Recovery requires a Host restart and reopening the Session, because worker termination cannot guarantee release of every process-owned native handle on every platform.

The [event-row decision](2026-11-25-sqlite-event-rows-and-derived-tables.md) still owns the physical schema, derived tables and transaction semantics. The [cold-storage decision](2026-11-26-sqlite-cold-sessions.md) still owns archives and the internal compaction API; its one-shot compaction connection runs in a separate worker. Both uses share a thin worker bootstrap, while the storage runtime remains importable for MessageChannel tests. No persisted format, default backend or public persistence interface changes.

The shared CJS artifact embeds the workspace JavaScript and the ESM-only `p-limit`/`yocto-queue` closure. Native bindings remain external. Plain-Node subprocess tests exercise this shipped entry without a source loader, including process death during an active import transaction.

## Alternatives considered

- **Replace SQLite or introduce a server database.** This would change deployment and storage semantics without addressing a demonstrated need for a different database. Isolating synchronous execution keeps existing files and recovery rules.
- **Turn every SQL statement into an independent asynchronous request.** This distributes transaction, lease and fork ownership across two runtimes and makes acknowledgement order harder to preserve. The worker owns complete existing logical operations.
- **Move only compaction into a worker.** Compaction is already isolated; ordinary writes, reads, upgrades and lock waits still need their own execution thread.
- **Send every live event immediately without a budget.** A busy worker can accumulate cloned messages and pending promises while the Host keeps producing events. Batching limits in-flight work, and the shared admission budget makes the remaining memory obligation explicit.
- **Automatically restart a lost worker and retry its writes.** A lost acknowledgement cannot establish whether a transaction committed, and some native leases remain process-owned. Automatic retry can duplicate history or compete with unreleased ownership.

## Consequences

The Host can dispatch timers and cancellation while SQLite waits for a genuine competing writer lock. Storage operations still share one worker, so that wait delays other SQLite operations for the same provider. Structured cloning, validation, worker startup and a second JavaScript isolate add latency and memory; the worker starts only on the first storage operation and is joined on disposal. The live-admission byte limit bounds serialized payload copies, not the process's total resident memory.

The [production worker tests](../../../../packages/session/session-persistence-sqlite/tests/worker.spec.ts) cover real lock contention, cancellation, bounded live admission, concurrent close, overflow, shutdown and unknown outcomes. The shared persistence suite continues to exercise the production worker; source-local fault injection separately mounts the unchanged storage implementation. [MessageChannel tests](../../../../packages/session/session-persistence-sqlite/tests/worker-runtime.spec.ts) exercise the importable runtime, while [Loader tests](../../../../packages/session/session-persistence-sqlite/tests/event-rows.e2e.ts) verify the built composition, cold archives and compaction. The [latency and memory diagnostic](../../../../packages/session/session-persistence-sqlite/tests/worker.perf.ts) compares the worker provider with direct execution on the same deterministic history in fresh processes.

## Measured costs — 2026-12-05

The diagnostic ran on a shared Linux x64 host with Node 24.22.3 in three alternating pairs of fresh processes, with Zstandard compression enabled and cold archiving disabled. Each process wrote the same 2,048 events (5,054,415 JSON bytes) in batches of 32, read the complete history and performed 100 reads of its last 50 events. The following values are medians; they describe this input and host load.

| Measurement | Direct execution | Built worker |
|---|---:|---:|
| First create and flush | 46.10 ms | 395.68 ms |
| Append 64 batches and flush | 263.99 ms | 421.82 ms |
| Read complete history | 182.45 ms | 207.98 ms |
| Read the last 50 events 100 times | 312.78 ms | 433.74 ms |
| Baseline process RSS | 128.11 MiB | 126.41 MiB |
| Process RSS after the workload and Host GC | 233.82 MiB | 288.89 MiB |
| Peak process RSS | 233.82 MiB | 288.89 MiB |

RSS includes every worker in the process. The final sample follows one Host event-loop turn and explicit Host garbage collection; worker collection is not forced. Peak and final RSS happened to match in these runs, and the worker's final RSS ranged from 288.42 to 324.64 MiB. Module loading before the first storage operation is outside the startup measurement. Use these results as a repeatable overhead diagnostic, with application load and concurrent Host work determining the actual cost.

A separate lock experiment made the Host's 100 ms timer own release of a genuine competing SQLite write lock. Direct execution delayed that timer to 23.45 s and the first append failed with a locked database. The built worker dispatched it at 101.33 ms, committed the first append and returned the caller's exact cancellation reason for the queued second append. The regression therefore verifies a completed write and cancellation under real contention, in addition to observing timer timing.
