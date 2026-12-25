---
description: "Deterministic static security auditor, version 2 skill tree hashing, and the skills-lock.json version 2 codec for DSH skill installers."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-audit

English | [中文](README.zh.md)

## Summary

Zero-network security checks for skills before they are installed: the version 2 skill tree hash, the `skills-lock.json` version 2 codec, and a static audit that reports blocked binaries, companion scripts, download-and-execute chains, Windows credential and persistence probes, and prompt injection. Every function is deterministic: the same files produce the same digest, lock text, and report.

## Table of Contents

- [Use this package](#use-this-package)
- [API](#api)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

It is a library, not a service or plugin: no `ctx`, no registrations, no state, and no network I/O.

**Hash.** `computeSkillTreeHash(files)` digests an in-memory tree and `computeSkillFolderHash(dir)` digests a directory through `readSkillDirectory(dir)`. Each file contributes its normalized path, a NUL byte, its byte length in decimal, a NUL byte, and its content to one SHA-256 stream, ordered by the UTF-8 bytes of the path. Text content is hashed with `\n` line endings; content holding a NUL byte is hashed unchanged. Root `metadata.json` and the `.git`, `__pycache__`, and `__pypackages__` directories are left out. `computeSkillFileHash(content, path = 'SKILL.md')` digests one file under a recorded path.

A directory read follows a symlink only when it resolves inside the skill directory, stays out of `.git`, and does not re-enter a directory the tree already includes; any other symlink fails with `SKILL_AUDIT_SYMLINK_ESCAPE`.

**Lock.** `parseSkillsLock(raw)` accepts only version 2 and requires `source`, `sourceType`, and `computedHash` on every entry; typed optional fields are validated and fields the format does not define are dropped. `stringifySkillsLock(lock)` writes the canonical file: every object key sorted, two-space indent, and one trailing newline.

**Audit.** `auditSkillTree(files)` and `auditSkillDirectory(dir)` return one `SkillAuditReport`. Its `digest` covers the files with safe paths, its `findings` are ordered by file path and then by line, and line `0` marks a finding about the path or the whole file.

| Rule | Severity | Reported for |
|---|---|---|
| `path-traversal` | `blocked` | A path that is absolute, holds a drive letter, a NUL byte, an empty segment, or a `..` segment. |
| `reserved-windows-name` | `blocked` | A path segment that names a Windows device such as `CON` or `LPT1`. |
| `blocked-binary` | `blocked` | An executable extension or a PE, ELF, or Mach-O header. |
| `companion-script` | `warn` | A script extension such as `.sh`, `.ps1`, or `.py`. |
| `download-and-execute` | `high` | A fetch or decode piped to a shell or an interpreter. |
| `windows-sensitive-probe` | `high` | Browser credential stores, SSH and GnuPG keys, wallets, `cmdkey`, and Run-key persistence. |
| `bidi-trojan-source` | `high` | A Unicode bidirectional control. |
| `zero-width-obfuscation` | `warn` | Three or more zero-width characters in one line. |
| `hidden-html-comment` | `warn` | An HTML comment of 500 characters or more. |
| `prompt-override` | `high` | A directive to ignore instructions, bypass approval, disable the sandbox, or act without asking the user. |

`riskLevel` is the highest severity among the findings, `blocked` is true only for a `blocked` finding, and `requiresConfirmation` is true for `warn` or `high` when nothing is blocked. `isBlockedSkillHost(url, blockedHosts = DEFAULT_BLOCKED_SKILL_HOSTS)` answers the host check an installer runs before it downloads anything.

-----

<a id="api"></a>
## API

```ts
import {
  DEFAULT_BLOCKED_SKILL_HOSTS,
  SkillAuditError,
  auditSkillDirectory,
  auditSkillTree,
  computeSkillFileHash,
  computeSkillFolderHash,
  computeSkillTreeHash,
  detectSkillPackGuides,
  isBinaryBytes,
  isBlockedSkillHost,
  isWindowsReservedDeviceName,
  normalizeSkillRelativePath,
  parseSkillsLock,
  readSkillDirectory,
  stringifySkillsLock,
} from '@deepseek-ai/dsh-skill-audit'
```

| Export | Role |
|---|---|
| `normalizeSkillRelativePath(path)` | Safe relative path with `/` separators; throws `SkillAuditError` for an unsafe one. |
| `isWindowsReservedDeviceName(segment)` | Whether one segment names a Windows device. |
| `isBinaryBytes(bytes)` | Whether content holds a NUL byte. |
| `computeSkillTreeHash(files)` | Version 2 digest of an in-memory tree. |
| `computeSkillFileHash(content, path?)` | Version 2 digest of one file. |
| `readSkillDirectory(dir)` | Hashed files of a directory, keyed by relative path. |
| `computeSkillFolderHash(dir)` | Version 2 digest of a directory. |
| `detectSkillPackGuides(paths)` | Normalized, deduplicated, sorted `guides/<...>.md` paths excluding `SKILL.md` and unsafe paths. |
| `parseSkillsLock(raw)` | Validated `SkillsLockFile`; throws `SkillAuditError` for a malformed one. |
| `stringifySkillsLock(lock)` | Canonical `skills-lock.json` text. |
| `auditSkillTree(files)` | `SkillAuditReport` for an in-memory tree. |
| `auditSkillDirectory(dir)` | `SkillAuditReport` for a directory. |
| `isBlockedSkillHost(url, blockedHosts?)` | Whether a URL's host is refused. |
| `DEFAULT_BLOCKED_SKILL_HOSTS` | Refused hosts, `['surge.sh']`. |
| `SkillAuditError` | Failure carrying `SKILL_AUDIT_INVALID_LOCK`, `SKILL_AUDIT_INVALID_PATH`, or `SKILL_AUDIT_SYMLINK_ESCAPE`. |
| `SkillLockEntry`, `SkillsLockFile`, `SkillLockSourceType`, `SkillAuditFinding`, `SkillAuditReport`, `SkillAuditRiskLevel`, `SkillAuditSeverity`, `SkillTreeInput` | Record types. |

<a id="model-experience"></a>
## Model Experience

None, as the package only hashes, locks, and audits skill files; a caller owns any model-visible text.

#### KV Cache effect

Nothing here enters a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Keyword rules are heuristic** — `phantom`, `edge`, and zero-width characters inside emoji sequences can raise a finding; `requiresConfirmation` is the intended response.
- **No size bound** — the caller bounds the tree; each excerpt is bounded to 200 characters, the number of findings is not.
- **Unsafe paths are not hashed** — a path finding is reported and the file is left out of `digest`.
- **Undeclared lock fields are dropped** — parsing then writing a lock file loses fields this format does not define.
- **Upstream parity is unverified** — the digest follows the documented `vercel-labs/skills` v1.12.2 algorithm, and no upstream fixture is checked in.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
