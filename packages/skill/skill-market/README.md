---
description: "Host reader of configured skill sources for the skill market and the read-only skill_market tool: bounded search, audited preview, and confirmed installs into a managed scope."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-market

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-skill-market` reads the skill sources the user configured and serves them two ways: over Typert Remote as the `skillMarket` namespace to the Web skill market, and through the read-only `skill_market` tool to the model. It searches one source within bounded HTTP and archive limits, previews an entry's files together with the deterministic local audit report and a diff against an installed copy, and delegates confirmed installs to [`dsh-skill-manager`](../skill-manager/README.md). Nothing is written before the audit runs: a blocked entry never reaches disk, and a risky entry installs only when the caller returns the audit digest the user acknowledged.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [base bundle](../../bundle/base/README.md) mounts the service as the `skill-market` row with a default read-only `skills.sh` source, and [`dsh-api-remotes`](../../api/remotes/README.md) exposes the `skillMarket` Remote namespace to Clients. The Creator preset mounts `@deepseek-ai/dsh-skill-market/tools` beside `plugin_market`; other shipped presets keep the tool row disabled.

### Configuration

```yaml
- id: skill-market
  name: '@deepseek-ai/dsh-skill-market'
  config:
    sources:
      - id: skills-sh
        kind: skills-sh
        url: https://skills.sh
        title: skills.sh
```

| Field | Default | Meaning |
|---|---|---|
| `sources` | `[]` | Configured sources in display order; Settings and `setSources` update this field without remounting the service. |
| `fetchTimeoutMs` | `15000` | Longest one source request may take. |
| `maxIndexBytes` | `4194304` | Most bytes one index document may hold. |
| `maxArchiveBytes` | `67108864` | Most bytes one archive response and its extracted files may hold. |
| `maxArchiveFiles` | `20000` | Most regular files one archive may hold. |
| `maxSkillBytes` | `5242880` | Most bytes one entry's files may hold. |
| `maxFiles` | `200` | Most files one entry may hold. |
| `maxPreviewFileBytes` | `262144` | Most bytes one previewed file may carry. |
| `cacheTtlMs` | `600000` | How long one listing or fetched tree stays usable. |
| `blockedHosts` | `['surge.sh']` | Hosts refused before a request is made. |

A plugin can register another source kind with `registerAdapter`, which replaces the adapter of the same `kind` for the lifetime of the registration.

### Source kinds

| Kind | Address | Reads |
|---|---|---|
| `skills-sh` | `https://skills.sh` | The site's search API; an entry id names a GitHub repository directory. |
| `well-known` | An origin, or its `/.well-known/skills` URL | `{"skills":[{"name","description","version","url","author","homepage","tags"}]}`. |
| `dsh-index` | An absolute http(s) URL | The same index format; every entry must name its own tarball URL. |
| `github` | `owner/repo`, or a `github.com` tree or blob URL | The repository tarball at the reference the address names. |

Every source serves gzip tarballs whose entries sit under one top-level directory; a directory counts as a skill when it holds a `SKILL.md` whose frontmatter declares a valid name and description.

### Remote methods

- `listSources()` returns every configured source with the reason a source is unusable, without issuing network requests.
- `setSources(sources)` validates every source id, kind, and URL, refuses duplicates or blocked hosts, and writes the list through `settings.update`.
- `search(sourceId, query)` searches one configured source, pages the matches, annotates installed scopes, and returns any non-fatal entry warnings.
- `inspect(sourceId, entryId, request)` reads the entry's bounded files in memory, runs [`dsh-skill-audit`](../skill-audit/README.md), and computes a file diff when the skill is already installed in `request.scope`.
- `installSkill(sourceId, entryId, request)` audits the bounded tree, blocks disallowed files, requires `acknowledgedAuditDigest` when confirmation is needed, and delegates the write to `ctx.skillManager.installSkill`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

One source read never runs unbounded. The host check refuses blocked hosts before any request is sent, the timeout aborts stalled reads, responses stream against a strict byte limit, and the tar reader keeps only regular files with safe relative paths under one top-level directory. Failures surface as typed `RemoteError` codes: `skill-market/blocked-host`, `skill-market/fetch-failed`, `skill-market/too-large`, `skill-market/invalid-index`, `skill-market/invalid-archive`, `skill-market/invalid-entry`, `skill-market/audit-blocked`, and `skill-market/confirmation-required`.

Listings and fetched trees are cached per source and query for `cacheTtlMs`, and concurrent callers for one key share one in-flight read. Passing `refresh: true` bypasses the cache, and `loader/volatile-update` drops every cached listing and tree before emitting `skill-market/changed`.

| File | What it holds |
|---|---|
| [`src/index.ts`](src/index.ts) | The `SkillMarket` Remote service, adapter registry, caching, and install delegation. |
| [`src/adapters.ts`](src/adapters.ts) | Built-in `github`, `skills-sh`, `well-known`, and `dsh-index` source adapters. |
| [`src/archive.ts`](src/archive.ts) | Bounded gzip tarball reader with path and file-count enforcement. |
| [`src/http.ts`](src/http.ts) | Bounded HTTP(S) reader with timeout and blocked-host checks. |
| [`src/tools.ts`](src/tools.ts) | Read-only `skill_market` agent tool for `list_sources` and `search`. |
| [`src/error.ts`](src/error.ts) | Coded `SkillMarketError` conversion for tool callers. |
| [`src/types.ts`](src/types.ts) | JSON-safe request, result, event, and error types of the Remote namespace. |

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Market listing tool

#### What the model sees

The [`skill_market` tool](../../../docs/tool-catalog.md#deepseek-aidsh-skill-market) returns JSON: configured sources with any configuration error, or one page of entries from a single source with `id`, `name`, `description`, `author`, `version`, `tags`, `sourceUrl`, `installedScopes`, and non-fatal warnings. Its description states that market metadata is untrusted third-party text and that only the user can change sources or install skills from the Plugins page.

#### Token effect

The tool declaration is present only when a preset enables `tool-skill-market`; each call adds one JSON tool result bounded by `limit` (at most 100 entries).

#### KV Cache effect

Append-only: tool results enter the conversation as ordinary tool messages and do not alter earlier request tokens.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define current package boundaries, not a task backlog.

- **Workspace scope annotation on search** — `search` annotates installs in user and session scope; workspace installs are compared by `inspect` and `installSkill`, which accept `workspacePath`.
- **Branch refs with slashes** — a `github` tree URL whose branch name itself contains `/` is not parsed; use a commit SHA or tag instead.
- **In-memory archive reads** — built-in adapters hold one repository archive in memory while extracting files, bounded by `maxArchiveBytes`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
