# Agent Note: Local subprocess spill joins bounded asynchronous writes

Status: implemented

English | [中文](2026-12-06-asynchronous-subprocess-spill.zh.md)

## Problem

Local subprocess collection already keeps a bounded tail and spills the complete observed stream after overflow. Its synchronous file opens and writes run in output handling, so storage latency can block unrelated host work. Replacing those writes with an unbounded promise queue would move the cost into retained memory and allow a process result to advertise an unfinished recovery file.

## Decision

The [local subprocess provider](../../../../packages/subprocess/subprocess-local/README.md) owns an optional asynchronous collection path selected by `asyncSpill`. It is disabled by default and applies to ordinary collected streams with a `spill` cap. `asyncSpillBufferBytes` limits each pull from such a stream. Output dispositions, tail and spill caps, process termination, and pipe-drain grace continue to come from the existing spawn request. No subprocess wire field or shell tool parameter is added.

The collector pulls a bounded byte slice, owns a copy of that slice, and waits for its spill work before pulling another. It preserves the same tail and whole-stream offsets used by existing readers. First overflow includes the retained prefix in the spill. Subsequent writes append the remaining observed stream while its total stays within the configured spill cap. The bound applies to collector-owned queued data, not to kernel pipes or buffers already owned by an upstream `Readable`.

The synchronous shared collector retains its existing API for adapters such as the SSH helper. The opt-in path belongs to local ordinary process binding, including the selected Windows Job, Linux scope, and fallback launches. PTYs, inherited descriptors, and caller-owned raw pipes keep their separate lifecycles. This decision concerns acquisition-time process output; the [tool output spill policy](2026-07-08-tool-output-spill-files.md) still owns retention of already-rendered tool results.

## Publication and settlement

Incremental reads expose the in-memory tail synchronously and can lag the one chunk awaiting disk work. They do not expose an asynchronous spill path while writes are outstanding. EOF, successful writes, and successful close establish the publication point for a complete file. Cap overflow, file I/O failure, stream error, or a forced drain cutoff withdraws the artifact. File I/O failure reaches the owner's reporter once; a throwing reporter cannot interrupt tail collection.

Direct process settlement starts the existing inherited-pipe grace interval. Backpressure does not reset or extend that interval. Once collection stops, successful and failed process outcomes both wait for owned writes and cleanup before settling `done`. Normal provider disposal joins `done` and managed-range exit. If range observation fails, it requests forced termination and independently stops and joins output collection before reporting that failure; it does not wait for a direct outcome that may never arrive or claim the range is empty. A drain cutoff preserves the observed tail but does not publish a supposedly complete file.

Files retain exclusive, random-named, owner-only creation in the existing private directory. Failed or incomplete files are removed where cleanup succeeds. A completed file remains a recovery artifact under the provider's existing retention policy. Close is not fsync: neither the synchronous nor asynchronous path promises power-loss durability.

## Alternatives considered

**Queue every output event and write later.** A slow disk could retain the whole command output. Pulling only after current work settles makes backpressure explicit and bounds the collector's queue.

**Publish the path as soon as open succeeds.** A consumer could treat pending or failed writes as complete output. The opt-in path publishes only after successful finalization.

**Finish the process result before the file.** A detached write would outlive result handling, plugin disposal, or temporary-directory cleanup. Waiting in `done` keeps ownership with the existing process handle.

**Change final tool presentation or generic spill storage.** Those layers receive already-acquired values and cannot remove synchronous writes in subprocess output handling. Their rendering and storage contracts remain separate.

## Consequences

Asynchronous writes allow the host to process other work during filesystem I/O, while backpressure can reduce producer throughput. A slow disk can also consume the existing pipe-drain interval and leave only a marked tail. The option therefore remains explicit and has no uncalibrated latency guarantee. It supplies no independent filesystem deadline: cancellation waits for already-started writes and cleanup; an unobservable or forced host exit can leave an unpublished partial file.

The [subprocess-spill benchmark](../../../../benchmarks/subprocess-spill/README.md) measures a real 20 MiB child stream with both modes and verifies complete spill bytes and the retained tail outside the timed interval. Event-loop delay samples describe scheduling observed on that host, not a universal upper bound on individual stalls. Native Windows behavior requires the corresponding platform tests and measurement; a Linux run covers the local POSIX path.

Each fresh worker reports child startup separately from output transfer, which runs from the emission request through `done` and the final tail read. Retained-memory observations keep the provider and result alive and exclude full-file hash verification; peak RSS belongs to the worker, not its child. Alternating configurations use the same built implementation and fixed input. These are observational comparisons without calibrated CI latency thresholds or a failing performance negative control; they do not establish disabled-mode overhead against an older revision.
