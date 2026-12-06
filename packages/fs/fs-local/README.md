---
description: "The host-filesystem backend for ctx.fs for deployments and maintainers choosing or debugging local file access."
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-local

English | [中文](README.zh.md)

## Summary

Use `dsh-fs-local` to read, list, watch, write, edit, patch, delete, and move files on the host. Relative paths use a configurable base; absolute paths and parent traversal remain unrestricted. Aliases share one identity. Optional guards reject stale versions, and text publication preserves permissions. Opt-in checkpoints retain bounded originals for explicit recovery. Moves report destination publication separately from source removal. Use `fs-sandbox` when mutations need confinement.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this backend when a composition needs `ctx.fs` backed by the real host filesystem and accepts a process-local implementation. The common path is explicit: load the backend, give it a base directory, and the model-facing tools (`dsh-tool-fs`) or your own plugins can read, write, and edit files.

### When to choose it

Choose `fs-local` for ordinary host-file access in a single process. Choose [`fs-sandbox`](../fs-sandbox/README.md) when a session's writes and edits must be confined to its workspace and temp roots — it extends this backend and adds only the mode fence. `config.cwd` is a resolution default, not a containment boundary: absolute paths and `..` escape it.

### Minimal configuration

Load the backend with a base directory; relative paths resolve against it, and absolute paths ignore it. A requested path that is `~` or starts with `~/` (or `~\` on Windows) begins at the host user's home directory; `~user`, later `~` segments, and directory entry names stay literal. A relative base is anchored to the provider process working directory, and display paths remain absolute. On POSIX, resolution follows filesystem semantics before lexical normalization: `symlink/..` reaches the parent of the link target, including when the final file does not exist yet. Directory listings preserve the same physical traversal in displayed child paths. Windows retains native drive-relative normalization.

```yaml
- name: '@deepseek-ai/dsh-fs-local'
  config:
    cwd: /absolute/path/to/workspace
```

| Field | Default | Meaning |
|---|---|---|
| `cwd` | `process.cwd()` | Base directory for relative paths |
| `diffBasisMaxBytes` | `10 MiB` | UTF-8 byte limit per overwrite-diff side; larger overwrites return `before: null` |
| `checkpoints.enabled` | `false` | Require owner-scoped captures and retain recovery history |
| `checkpoints.maxFileBytes` | `16 MiB` | Maximum original bytes per file when block cloning is unavailable |
| `checkpoints.maxTotalBytes` | `64 MiB` | Maximum logical original bytes in one checkpoint, including cloned files |
| `checkpoints.maxFiles` | `64` | Maximum distinct paths in one checkpoint |
| `checkpoints.maxCheckpoints` | `8` | Maximum retained checkpoints across this provider's owners |
| `checkpoints.ttlMs` | `1800000` | Retention lifetime; expired records are removed on history access or a new capture |
| `readCache` | `false` | Retain verified small `readText` results between calls |
| `readCacheMaxBytes` | `64 MiB` | Retained text budget, charged at two bytes per UTF-16 code unit |
| `readCacheMaxFileBytes` | `2 MiB` | Largest raw file eligible for text retention |
| `readCacheMaxEntries` | `1024` | Retained-file count, including empty files |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-fs-local) is the exhaustive source for every accepted field and its JSDoc.

### What you can do

Read regular UTF-8 files whole or as streams, read bounded bytes, and list one directory level. Writes, literal edits, patches, and deletions serialize per target. Moves lock both targets in lexical order. `patchText` checks the version before calling `applyHunks`; `deleteFile` removes only a regular file. Missing sources use `FS_STALE_VERSION`, unmatched hunks use `FS_PATCH_MISMATCH`, and identical move targets use `FS_SAME_TARGET`.

Patch and move text is LF-normalized internally and restored using the source line-ending style; outcome text uses LF. Delete bases and overwritten destination bases follow `diffBasisMaxBytes`. A move checks cancellation before staging the destination, then completes both effects; a source-removal failure returns the published destination with `sourceDeleted: false`. Atomic write failures map denied directory or staging creation to `FS_PERMISSION_DENIED` and other Node I/O errors to `FS_IO_ERROR`. Resolution, metadata, read, and listing failures pass through `fsErrorFromErrno` from `dsh-fs`, so every errno becomes an `FsError` code; a thrown value without an errno code is a defect and propagates unchanged.

Read, listing, and mutation failures are typed `FsError`s with stable codes — `FS_NOT_FOUND`, `FS_NOT_TEXT` (binary content), `FS_STALE_VERSION` (changed since observation), `FS_EDIT_NOT_FOUND` or `FS_AMBIGUOUS_EDIT` (no unique literal match), and others — so callers branch on the code, never on message text. A missing target on an edit reports `FS_STALE_VERSION` whether or not the version guard is supplied.

Chokidar observes one file or a directory's direct entries through OS events, without polling or recursive watching. Files use a filtered parent-directory watch, so readiness also covers creation of an initially missing file. File watches cover in-place writes, atomic replacement, deletion, and same-path recreation while the parent directory remains.

<a id="optional-file-recovery"></a>
### Optional file recovery

Enable `checkpoints.enabled` on the provider and `checkpoints` on `dsh-tool-fs` to expose `file_history`. For a shipped profile, patch the existing `fs-sandbox` and `tool-fs` entries; `fs-sandbox` inherits these limits and rechecks current write permissions before restoration. Existing compositions remain unchanged when checkpoints are disabled. When enabled, every mutation through this provider requires a live `captureChanges(owner, action)` scope; uncaptured writes reject with `FS_CHECKPOINT_REQUIRED`.

The current automatic capture consumers are `dsh-tool-fs`'s `write`, `edit`, and `apply_patch`. Other direct `ctx.fs` consumers, including `tool-str-replace-editor`, SSH helpers, and experimental connectors, must wrap their mutations in `captureChanges` before enabling checkpoints on their provider. Their existing writes otherwise reject with `FS_CHECKPOINT_REQUIRED`; switching the provider does not automatically adapt those consumers.

Plugin callers pass a stable owner object, normally the current Agent, to `captureChanges`. The callback's return value remains under `value`; a changed group also returns a checkpoint summary. The provider captures original bytes or original absence inside the mutation locks for `writeText`, `writeBytes`, `editText`, `patchText`, `deleteFile`, and both ends of `moveFile`. Repeated changes to one path retain its first original. Nested captures with the same owner join the group. The entire capture is serialized with other captures through this provider, including different owners.

`listCheckpoints(owner)` returns only that owner's retained records. If a callback fails after changing a file, its original error still propagates and the completed changes remain in history. `rollbackCheckpoint(owner, id, signal, sandboxPolicy)` first checks every recorded post-change version and backup; a conflict rejects before restoration begins. It then restores original bytes and permissions or removes newly created files. A completed restore consumes its record. A failure or cancellation after restoration starts returns `status: partial`, `restoredPaths`, and the failed path; remaining entries stay available for a later attempt. A multi-file restore is sequential and is not an atomic transaction.

On supported Windows ReFS volumes, the provider attempts block cloning into a private directory beside each original, keeping source and backup on the same volume. Unsupported filesystems use bounded byte copies. A copy above `maxFileBytes`, a group above its total-byte or path-count limit, or a backup failure rejects the affected mutation before it writes. Clone I/O failures propagate instead of silently copying. These limits bound logical original bytes, not physical disk allocation, and no fixed latency or zero-space guarantee is implied.

### Reusing small text reads

Set `readCache: true` to reuse decoded text from unchanged small files. Each lookup still opens the file for reading and checks its descriptor metadata, so a cached result does not bypass current OS read authorization. A changed device, inode, size, modification time, or change time invalidates the entry. Eligible misses enter a least-recently-used cache only when the opened file remains stable across the read. The setting changes `readText` only; streaming, byte reads, edits, and diff bases keep their existing acquisition paths.

The provider owns the cache. Mutations invalidate their targets before and after the operation, including both paths of a move, and prevent overlapping reads from repopulating older entries. Disposing the provider releases retained text and disables later admission. The byte budget covers the conservative text charge; paths, entry objects, and map overhead are separately limited by the entry count. These are retention limits, not bounds on a caller's whole-file read or returned string. Setting `readCache: false` restores uncached reads.

-----

<a id="optional-ntfs-companion-metadata"></a>

## Optional NTFS companion metadata

Set `metadataEnabled: true` to expose companion records on Windows. Defaults are `metadataMaxBytes: 65536` for the complete UTF-8 record, `metadataMaxFileBytes: 16777216` for the primary content hashed per operation, and `metadataMaxStreams: 128` for stream enumeration. All bounds must be positive safe integers. The consumer additionally requires `metadata: true` on `tool-fs`; unsupported hosts omit that tool. A non-NTFS target returns `FS_METADATA_UNAVAILABLE`.

The provider writes only `:deepseek-harness.metadata:$DATA`, using handle-bound `BackupRead`/`BackupWrite` through Koffi. It opens an existing primary file with no write/delete sharing, rejects reparse points and non-files, validates the opened identity/version and NTFS capability, and never creates a missing primary file. A SHA-256 digest detects changed primary bytes before returning a summary; stale records return no old content. A clear replaces the stream with a bounded null record. Primary content and unrelated streams, including `Zone.Identifier`, are preserved. Native context cleanup and handle close are both attempted on every path.

This opt-in cache is not a multi-stream transaction or a checkpointed document edit. Incompatible open-file sharing fails safely. Copying to another filesystem or replacing a file may discard its streams; applications must tolerate absent metadata. The fixed-name stream is not a secret store. `tests/metadata-native.spec.ts` verifies native round trips on a Windows NTFS temporary directory; other hosts explicitly skip it.

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the local backend and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The backend builds on three ideas:

- **Realpath identity.** The `targetKey` is the file's `realpath`, so two input paths reaching the same file through symlinks share one identity, and writes land on the link target while preserving the link.
- **Atomic publication.** Writes stage into an exclusive temp file inside a private staging directory next to the target, fsync, then publish; an existing file's mode is preserved and Windows DACLs survive replacement.
- **One mutation critical section.** A per-target FIFO lock serializes read→guard→write windows, so concurrent writes and edits are deterministically ordered — one wins, the rest see the new version and reject as stale.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Service wiring: `LocalFileSystem`, `Config`, per-target mutation lock |
| [`src/fsio.ts`](src/fsio.ts) | Cordis-free raw I/O: probe, reads, atomic write, literal edit, line-ending handling |
| [`src/read-cache.ts`](src/read-cache.ts) | Instance-owned text retention, eviction, and admission generations |
| [`src/win32.ts`](src/win32.ts) | Windows-specific DACL preservation for atomic replacement |
| [`src/checkpoints.ts`](src/checkpoints.ts) | Owner-scoped capture, retention limits, conflict checks, and sequential restoration |
| [`src/refs-clone.ts`](src/refs-clone.ts) | Lazy Win32 block-clone backend and unsupported-filesystem fallback decision |
| [`src/refs-security.ts`](src/refs-security.ts) | Windows checkpoint DACL capture and application through file handles with `READ_CONTROL` and, for application, `WRITE_DAC` |

### Write path

Each write probes the target, enforces the optional guard (`createIfAbsent` or `replaceIfVersion`), captures a bounded `before` diff basis when both sides are small enough, stages the new content next to the target, fsyncs, and publishes atomically. Guarded creation uses a hard-link publication that never replaces a concurrent creator, rejecting it with `FS_NOT_OBSERVED` instead.

### Edit path

Each edit probes, verifies the version guard before literal matching (so stale edits report `FS_STALE_VERSION`, never a misleading no-match), reads the file, applies the literal replacement with LF normalization, restores the file's dominant line-ending style, and republishes — all inside the per-target lock.

### Ownership and invariants

Raw I/O is Cordis-free and independently unit-tested in `src/fsio.ts`; `src/index.ts` stays thin wiring. `config.cwd` is a resolution default only — containment is the job of `fs-sandbox` or a `tools/execute` permission plugin. Cancellation is a best-effort `AbortSignal` checked before and after each asynchronous probe. For watches, the signal cancels initialization; after readiness, the caller must await the returned close function.

Optional text retention uses the existing high-resolution version token from the same open descriptor used to read the bytes. The cache admits immutable decoded strings rather than caller-owned byte arrays. [The read-cache decision](../../../.agents/notes/implemented/architecture/2026-12-06-local-text-read-cache.md) explains permission checks, mutation ordering, and freshness limits.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the contract to the adjacent backends, tools, and policies.

- [Filesystem subsystem](../../../docs/subsystems/filesystem.md) — exhaustive provider contract, policy events, and error taxonomy.
- [dsh-fs](../fs/README.md) — the `ctx.fs` contract this backend implements.
- [fs-sandbox](../fs-sandbox/README.md) — the sandbox-enforcing backend that extends this one.
- [tool-fs](../tool-fs/README.md) — the model-facing tools that consume `ctx.fs`.
- [fs-observation-policy](../fs-observation-policy/README.md) — the policy plugin that guards mutations through the `fs/*` events.
- [Windows DACL preservation note](../../../.agents/notes/archived/bug-fix/2026-07-19-windows-atomic-write-dacl-preservation.md) — why atomic replacement copies the target's access policy.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-fs`, which renders this provider's line-windowed UTF-8 content, mutation acknowledgements, and exact provider messages in capped retained results while versions, atomic-write mechanics, and directory metadata remain internal.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the local backend is a poor fit or needs special operational care. They are current package constraints, not a general filesystem comparison or a task backlog.

- **`config.cwd` is not a sandbox** — it is a resolution default, not containment: absolute paths and `..` escape it. Enforce containment with a stricter `ctx.fs` backend or a permission plugin on the `tools/execute` waterfall.
- **Linux parent-directory recreation** — restoring observation after a parent directory is deleted and recreated is deferred; same-path file recreation while its parent remains is supported.
- **Version tokens depend on filesystem metadata** — they combine device, inode, size, nanosecond mtime, and nanosecond ctime; a storage layer that cannot update any of those facts for a rewrite can still defeat the stale guard.
- **Text caching uses metadata freshness** — it still performs open/stat/close I/O and provides no snapshot isolation from concurrent external writers or rewrites that preserve every version field. It retains decoded text in the provider process until eviction or disposal; no watcher, TTL, cross-provider sharing, or persistence is involved.
- **`editText` holds the whole file (plus the edited copy) in memory** — streaming exists only on the read path.
- **A sub-limit overwrite still buffers a contextual basis** — `writeText` may retain up to just below `config.diffBasisMaxBytes` of prior text in addition to the caller-owned replacement; the bound does not cap the returned `after` value or the whole-file presentation fallback.
- **Binary detection is asymmetric** — reads NUL-sample only the first 8192 bytes while edits scan the whole buffer, so a file with a late NUL reads fine but rejects edits.
- **The per-target mutation lock is in-process only** — guarded creation still uses an atomic no-replace publication across processes, but replacement writers in another process are caught only when the optional version guard observes their metadata change; they are never serialized.
- **Guarded creation requires hard-link support** — filesystems or mounts that reject hard-link publication cannot serve `createIfAbsent`; the backend preserves the missing target and reports `FS_IO_ERROR`.
- **Post-commit cleanup is best effort** — a successful publication remains successful if removal of its owner-only staging directory fails, leaving private residue for later operator cleanup.
- **Checkpoints last only for the provider lifetime** — history is held in memory, expires on access, and is removed on disposal. It is not crash recovery or a durable backup. Shell commands and external applications are outside its capture scope.
- **Recovery has a deliberately narrow scope** — original regular-file bytes, absence, mode, and Windows DACLs are retained; directory trees, timestamps, ownership, extended attributes, alternate data streams, and already-open application state are not restored. Concurrent external writers can still race the final filesystem operation; metadata checks do not provide an OS-wide transaction.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
