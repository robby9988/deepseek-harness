---
description: "Skills tab of the Web Plugins page: browse configured skill sources, inspect files and local static security audits, and manage installed skills across scopes."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-skill-market

English | [中文](README.zh.md)

## Summary

`ui-skill-market` contributes the **Skills** tab to the **Plugins** page through the `plugins.tab` slot declared by [`ui-plugin-manager`](../ui-plugin-manager/README.md). Users switch between read-only discovery across configured skill sources (defaulting to `skills.sh` with per-source error isolation) and managed skill controls across user, workspace, and session scopes. Selecting any discovered skill opens a four-tab inspection view covering overview Markdown, bounded file previews, deterministic local security audit findings with amber risk confirmation or binary hard blocks, and pre-update file diffs; installed skills expose enablement and model auto-invoke switches, live integrity audits, snapshot rollback, and uninstall.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [web-app bundle](../../bundle/web-app/README.md) mounts this package as the `ui-skill-market` row beside `ui-plugin-manager`. Open **Plugins** in the left sidebar and choose **Skills**.

- **Discover skills** searches the selected configured source without writing to disk or running scripts. Source failures stay isolated to the selected source and offer a retry button while other sources remain usable. **Manage skill sources…** adds or removes `skills-sh`, `github`, `well-known`, or `dsh-index` entries through `skillMarket.setSources`.
- **Inspect before install** fetches bounded files in memory and renders four tabs: **Overview** (`SKILL.md` Markdown and origin metadata plus scope and `modelInvocable` controls), **Files & source** (bounded text previews with companion-script and blocked-binary badges), **Security audit** (local `skill-audit` digest, findings with line numbers and file jump, amber risk confirmation when scripts or warnings are present, and a hard block when disallowed binaries or unsafe paths appear), and **Versions & diff** (pre-update file changes against an installed copy in the selected scope).
- **Installed** lists managed skills from `skillManager.list` with inline **Enabled** and **Model auto-invoke** toggles, file preview, live `skills-lock.json` integrity verification, snapshot rollback, and uninstall confirmation.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`SkillMarketController` in [`src/client/skill-store.ts`](src/client/skill-store.ts) owns all `remote.skillMarket` and `remote.skillManager` calls in a React-free `SnapshotStore`, discarding stale sequence responses and refreshing on `skill-market/changed`, `skill-manager/changed`, and `connection/reset`. [`src/client/SkillMarketSection.tsx`](src/client/SkillMarketSection.tsx) is a pure presentation component styled exclusively through `--dsw-*` semantic CSS tokens with zero `backdrop-filter`. All product copy lives in [`src/client/locales.ts`](src/client/locales.ts) under the `skillMarket` locale namespace.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as this package renders Host skill market and skill manager data in the browser and adds nothing to model requests.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Managed skills only in Installed** — directory skills discovered only by `dsh-skill-filesystem` without a `skill-manager` record are not listed for rollback or uninstall here.
- **Plain Markdown previews** — `SKILL.md` previews omit raw HTML through `MarkdownText` with `omitHtml`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
