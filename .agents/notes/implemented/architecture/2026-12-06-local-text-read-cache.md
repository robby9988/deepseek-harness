# Agent Note: Local text retention verifies an opened file before reuse

Status: implemented

English | [中文](2026-12-06-local-text-read-cache.zh.md)

## Problem

Repeated reads of unchanged small files repeat content acquisition and UTF-8 decoding. A process-wide cache keyed only by a path and modification time would retain state beyond its provider, miss replacements or timestamp restoration, and could return text after the operating system revoked read access.

## Decision

The [local filesystem provider](../../../../packages/fs/fs-local/README.md) offers optional, instance-owned retention for `readText`. The default is disabled. The provider reuses immutable decoded strings and keeps the existing uncached paths for streaming, byte reads, editing, and diff bases. The sandbox filesystem inherits this setting together with the local provider's other configuration; its per-call mutation policy remains independent.

Every eligible lookup opens the current target with read access, checks that the opened descriptor is a regular file, and compares the existing version token: device, inode, size, nanosecond modification time, and nanosecond change time. A hit avoids content acquisition and decoding but still performs metadata and descriptor I/O. A miss reads from that same descriptor. Admission requires an eligible actual byte length, equal before/after versions, a byte length matching the opened size, successful descriptor close, and no observed cancellation.

The least-recently-used cache has independent limits for raw file eligibility, retained text cost, and entry count. Text costs two bytes per UTF-16 code unit, while the entry limit also bounds empty files and per-entry bookkeeping. These limits describe retained cache values; the existing whole-file read still acquires and returns the complete file. Metadata and path storage contribute additional memory.

## Mutation and disposal ordering

The provider invalidates every participating target inside its existing mutation critical section, both before the operation and in its completion cleanup. This includes failures and both sides of moves. Each invalidation advances an instance-wide admission generation, so a read overlapping any mutation cannot repopulate the cache using an earlier generation. Unrelated valid entries remain reusable; a concurrent mutation can prevent a safe but unnecessary new admission.

The provider's Cordis effect owns disposal. Disposal clears entries and permanently disables admission, including admission from an already-running read. The cache neither joins reads across callers nor owns their cancellation. Every caller retains its ordinary read operation and error result; no new persistent state, tool argument, model text, or Session event is introduced.

## Alternatives considered

**Path plus modification time.** The existing high-resolution version token also observes object replacement, size changes, and change time. Reusing it avoids a second, weaker freshness definition.

**Metadata checks without opening the file.** Metadata visibility does not establish current permission to read content. Opening for each lookup retains that operating-system authorization check at the cost of descriptor I/O.

**Watchers or a short TTL as the freshness authority.** Missed events and the interval before expiry can return stale text. Events and TTLs are unnecessary for this bounded cache because every lookup verifies the opened object.

**Caching mutable byte buffers or editing bases.** Byte callers own mutable results, and edits require current content for their guarded publication. Restricting reuse to immutable text avoids copy ownership and write-basis coupling.

## Consequences

Repeated reads can avoid content reads and decoding while retaining additional provider memory. Small files may save too little work to offset descriptor and metadata checks; the option remains explicit and disabled by default. This is not snapshot isolation: a concurrent external writer can change a file after observation, and a storage layer that preserves every version field can defeat freshness checks. Disabling caching restores the previous acquisition path; changing configuration recreates the provider and its cache.

The [owning tests](../../../../packages/fs/fs-local/tests/read-cache.spec.ts) exercise file identity, permissions, limits, mutation overlap, cancellation, and disposal. The [read-cache benchmark](../../../../benchmarks/fs-read-cache/README.md) compares complete reads and the model-facing read tool with the option off and on. Its measurements distinguish first reads from repeated reads and include retained memory. Native Windows behavior requires the platform test lane; a Linux measurement does not validate NTFS-specific timing.

The measured interval ends when the provider or tool returns, before content verification. Fresh workers retain the provider and final caller result across the memory endpoint; that result can share the cached string, so the difference is not the cache's standalone cost or a capacity test. Fixed synthetic workloads and alternating same-build configurations isolate the selected option. There is no calibrated CI latency threshold or failing performance negative control yet, and this comparison does not measure disabled-mode overhead against a parent revision.
