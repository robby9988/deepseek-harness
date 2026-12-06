# Agent Note: Batch-owned resources and prepared read sharing

Status: implemented

English | [中文](2026-12-06-batch-resource-scheduling.zh.md)

## Problem

The existing rolling tool pool distinguishes parallel-safe calls from exclusive barriers. That distinction cannot express two writes whose resource sets do not intersect. Duplicate reads can also repeat expensive acquisition, but a read tool may perform caller-specific work: filesystem reads record observations used by later write policy, and workspace search prepares the caller's working directory. Sharing complete tool executions would omit that work for followers.

## Decision

The [tools service](../../../../packages/core/tools/README.md) keeps resource scheduling and prepared-read Singleflight as independent, default-disabled options owned by one root batch. Resource declarations extend the existing scheduler; they do not replace tool availability, policy, approval, or result settlement. Tools own canonical resource names and alias coverage. Missing write keys remain a global barrier because the generic executor cannot derive resource identity from an argument name.

Leases continue through post-execute policy and ordered result commit. Releasing at body completion would let a later conflicting call run before the earlier policy has settled. Atomic acquisition avoids holding a partial multi-resource set; conflicting waiters retain order while unrelated resources can proceed. A scheduler failure withdraws queued acquisitions and drains started bodies before releasing leases.

Prepared reads separate caller-owned work from shareable acquisition. Every caller independently prepares and retains its wrappers, validation, rendering, policies, metrics, and result. Sharing requires the exact definition, captured provider or authority scope, canonical arguments, and prepared key to match. The last uncancelled participant controls shared cancellation, and every participant awaits acquisition quiescence. Completed values and failures are not retained as a cache. The first consumer, `glob`, resolves each caller's working directory before sharing search acquisition through the captured subprocess provider.

## Alternatives considered

**Service-wide locks.** An outer program can wait for nested tool calls. A global fallback write lock held by the outer call would block those calls and deadlock. Batch ownership provides an explicit lifetime without inventing reentrant execution-tree authority; it deliberately gives no cross-batch exclusion guarantee.

**Whole-body sharing for every read.** Read access does not imply absence of invocation-owned observations, preparation, or context. A dedicated prepared acquisition keeps those effects with each caller and makes the shared operation explicit.

**Executing after a streamed JSON object closes.** Syntactic closure does not commit a model call. Even an authoritative block-end precedes attempt settlement: retry, refusal, truncation, and cancellation can discard the calls. The current loop admits tools only after the assistant message commits. Ordinary pipeline dispatch during that transient interval would move approvals and observations ahead of durable admission; that behavior requires a separate attempt-owned design.

## Consequences

Declared disjoint resources can overlap while model-order results and conservative unknown-tool barriers remain intact. Prepared sharing removes repeated acquisition only when eligible calls overlap; it does not reuse completed values or cross Agent, batch, or PTC program lifetimes. Filesystem mutation tools retain their existing classification until their owners provide canonical resource preparation. Native Windows timing and cross-Agent deduplication are separate concerns, not consequences of these options.

Deterministic scheduler tests cover conflict order, policy reclassification, nested batches, abort, and failed settlement. Prepared-read tests cover authority identity, independent preparation, cancellation ownership, failure eviction, and per-call observations. Loader composition verifies configuration and durable tool order; the [scheduling benchmark](../../../../benchmarks/tool-scheduling/README.md) measures production execution with fixed synthetic capabilities and distinguishes those capabilities from shipped filesystem tools.
