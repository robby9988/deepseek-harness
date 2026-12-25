---
description: "Session usage and cost overviews, day listings, context inspection, fleet lineage, and the provenance pricing engine with live price overrides, for deployments and maintainers composing or debugging session insights."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-insights

English | [中文](README.zh.md)

## Summary

Use this package to read what a deployment's sessions consumed and cost: token and cost overviews for a reporting window, the sessions active on one UTC day, the context composition of a single session, the lineage of an agent fleet, and the effective pricing catalog. Costs are recomputed on every read under the configured price overrides, so a price edit applies to all history at once. The figures come from a disposable SQLite index that the service rebuilds from canonical Session data. Browser callers reach these reads through the insights controller, which also enforces per-session access.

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

Mount this package beside the session store, the projection registry, and the session query service when a composition should report usage, cost, context, or fleet facts. The service injects `sessions`, `sessionProjections`, and `sessionQuery`; it becomes active only once all three are available, and the `ctx.sessionInsights` key is absent until then.

### When to choose it

Choose it when a surface shows aggregated usage or cost, inspects what fills a session's context, or traces which session spawned which. The `sessionUsageLedger` projection unit registers with the projection registry at activation and records per-request token usage on every session, so the ledger keeps accumulating while the derived index is closed. Browser surfaces call the [insights controller](../../api/insights-controller/README.md) rather than this service directly; that controller validates wire input and decides per-session access.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-projection'
- name: '@deepseek-ai/dsh-session-query'
- name: '@deepseek-ai/dsh-session-insights'
  config:
    path: /absolute/path/to/session-insights.db
    openAt: first-query
```

| Field | Default | Meaning |
|---|---|---|
| `path` | required | Dedicated derived-index SQLite path, or `:memory:` to keep the index in process |
| `openAt` | `startup` | `startup` opens the index at activation; `first-query` defers it to the first overview or day query; `never` disables those two queries |
| `journalMode` | `wal` | `wal`, `delete`, `truncate`, or `persist` |
| `staleAfterDays` | `30` | Age in days after which a verified catalog date counts as stale; a Settings field |
| `pricingOverrides` | `[]` | User prices applied before every catalog tier; a Settings field |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-insights) is the exhaustive source for every accepted field and its JSDoc.

### Queries

`ctx.sessionInsights.getOverview(request)` reports one window: a trailing preset (`'7d'`, `'30d'`, `'90d'`, `'365d'`), `'all'`, or an explicit inclusive `fromDay`/`toDay` range, narrowed by `cwd`, `provider`, and `model` and measured against `nowMs`. The result carries headline KPIs, a 52-week heatmap, a daily series, per-route and per-directory breakdowns, the ten largest sessions, and contributor sections. `getDaySessions({ day })` lists the sessions with a request on one `YYYY-MM-DD` UTC day.

`inspectContext(sessionId, { topItemsLimit })` returns the heuristic composition of a session's current context: system-prompt sections, declared tool schemas, the largest surface items, compaction events, and the occupancy of the latest request. `getFleet(sessionId)` returns the lineage tree from the outermost known ancestor down to the target and its descendants, with per-node usage, context pressure, timing, and cost. `listPricingCatalog(options)` returns the effective catalog: the configured overrides first, then the verified rows, then optionally the catalog fallback rows; extra `overrides` passed in the options list before the configured ones.

### Pricing and Settings persistence

A route's price comes from the first tier that knows it: a user override, a primary-source verified row, or the pi-ai catalog. An unknown route, or a row whose rates are all zero without a `knownFree` mark, is unpriced and evaluates to a `null` cost, never to `$0.00`. Rates are those in effect on the evaluation day, so a scheduled price change flips a route's price on its `effectiveFrom` day, a route with a peak schedule prices off-peak settlements at its off-peak rates, and a prompt-size tier replaces the base rates when the prompt exceeds the tier bound.

`staleAfterDays` and `pricingOverrides` are volatile Config fields of the `session-insights` Loader entry. A browser or in-process caller edits them through the settings namespace — `ctx.remote.settings.update`, `replace`, or `mutate` with `ns` set to that entry's id — and the settings service stores the new value under the entry's `config` in the profile patch while the Loader re-applies it to the running service. `ctx.sessionInsights.config.pricingOverrides.get()` reflects the edit immediately, without a restart, and because every cost is evaluated when it is read the new price applies to every earlier request as well: the next `getOverview`, `getDaySessions`, `getFleet`, or `listPricingCatalog` call reports the recalculated figures. The [insights controller spec](../../api/insights-controller/tests/insights-pricing-override.host.spec.ts) exercises this path end to end over a real Loader tree.

### Failures and recovery

Typed `InsightsError` failures carry stable codes: `INSIGHTS_SQLITE_DISABLED` when the index is configured with `openAt: never`; `INSIGHTS_INVALID_REQUEST` for a malformed or inverted window or day; `INSIGHTS_SESSION_NOT_FOUND` when an inspected or traced session is not in the logical corpus; `INSIGHTS_DUPLICATE_CONTRIBUTOR` when a contributor id registers twice; and `INSIGHTS_DATABASE_FAILED` when the index cannot open or answer. A failed opening holds no handle; the next query retries it. Disposal closes an open index.

### Contributor seam

A plugin extends every overview and inspection with its own sections through `ctx.sessionInsights.registerContributor({ id, overview?, context? })`. Each hook's sections are appended in registration order; a hook that throws is logged and skipped, so one contributor cannot fail a read. The registration is an effect on the calling fiber, so disposing that fiber removes the contributor; the returned disposer removes it earlier.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the service; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

- **Ledger first, index second.** The `sessionUsageLedger` projection folds each session's settled requests into cost-evaluable cells keyed by UTC day, provider route, peak slot, and prompt band. The derived SQLite index then aggregates those cells across sessions, so one reconciliation serves every window.
- **Costs are computed at read time.** The index stores token counts, never prices. Every query evaluates the cells against the overrides and staleness age in effect at that moment, which is what makes a Settings edit retroactive.
- **Provenance travels with every figure.** Each priced breakdown records where its price came from and how current it is, so a surface can distinguish a verified price from a catalog fallback or an override.
- **A disposable, guarded index.** The database carries its own application id; a foreign or unowned file is refused before any mutating pragma, and an owned file at another schema version is rebuilt in place.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The `ctx.sessionInsights` service: Config, index lifetime, the five reads, and the contributor seam |
| [`src/ledger-projection.ts`](src/ledger-projection.ts) | The `sessionUsageLedger` projection unit and the peak-slot and prompt-band classifiers |
| [`src/aggregate.ts`](src/aggregate.ts) | Window resolution and the overview and day-listing math over indexed cells |
| [`src/sqlite-store.ts`](src/sqlite-store.ts) | Reconciliation against persistence, the live session store, and the projection cache |
| [`src/schema.ts`](src/schema.ts) | Derived-index schema, application-id ownership, and the open guard |
| [`src/pricing-catalog.ts`](src/pricing-catalog.ts) | The verified and catalog price rows |
| [`src/pricing-engine.ts`](src/pricing-engine.ts) | Price resolution by tier, scheduled changes, peak schedules, prompt tiers, and the catalog listing |
| [`src/context-inspector.ts`](src/context-inspector.ts) | Heuristic context composition and occupancy of one session |
| [`src/fleet.ts`](src/fleet.ts) | Fleet lineage tracing and rollup |

### Index lifecycle

Under `first-query` the service activates without importing `node:sqlite`; the first overview or day query opens the index and an unusable file fails that query with `INSIGHTS_DATABASE_FAILED` instead of failing activation. Under `startup` the same opening happens during activation. Every query first reconciles the index: persistence snapshots whose revision changed are re-read, live sessions shadow their persisted rows through connection-local TEMP tables, and the projection cache supplies checkpoints where it is mounted. A power loss can discard recent index transactions because the WAL index runs at `synchronous=NORMAL`; reconciliation restores them from canonical Session data.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the service contract is not enough. They move from the browser entry point to the units this package reads and the pricing evidence.

- [Insights controller](../../api/insights-controller/README.md) — the `insights` Remote namespace over this service: wire validation, failure codes, and per-session access.
- [Session projection registry](../../session/session-projection/README.md) — the registry the `sessionUsageLedger` unit registers against.
- [Session query](../session-query/README.md) — the exact reads and lineage traces behind inspection and fleet tracing.
- [Session stats](../../session/session-stats/README.md) — the whole-log turn and step counts the overview's KPIs draw from.
- [Session projection subsystem reference](../../../docs/subsystems/session-projection.md) — projection units, snapshots, and the change feed.

-----

<a id="model-experience"></a>
## Model Experience

None, as the service derives read models from already-logged session events and registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request, and a Settings edit of its pricing fields changes no model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when this package is a poor fit or needs operational care. They are current package constraints.

- **Trusted context-wide service** — `ctx.sessionInsights` performs no caller authorization; an in-process caller enforces its own policy, and browser callers go through the insights controller, which decides the session-addressed reads per Session.
- **Synchronous SQLite execution** — `DatabaseSync` blocks the JavaScript thread while a query runs and cannot interrupt a statement already executing.
- **Estimates, not invoices** — costs use the configured catalog and overrides; an unpriced route yields a `null` total with `unpricedRequests` counting what is missing, and a verified row older than `staleAfterDays` is reported as stale rather than repriced.
- **Single-owner derived index** — one service in one process owns each index path; external writers and multi-process sharing are unsupported.
- **Disabled index disables two reads only** — under `openAt: never` the overview and day listings fail with `INSIGHTS_SQLITE_DISABLED` while context inspection, fleet lineage, and the pricing catalog keep working.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
