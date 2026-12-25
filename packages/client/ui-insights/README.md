---
description: "Unified session insights (context, performance, fleet), composer context shortcut, /context command, and global usage dashboard with an editable reference pricing catalog."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-insights

English | [中文](README.zh.md)

## Summary

Adds the unified Session `Insights` tab (`Context`, `Performance`, and `Fleet` views) beside Chat and Trajectory, a composer `ContextMeter` action (`Inspect context`), a zero-side-effect `/context` slash command, and a root-scoped `Usage insights` sidebar panel containing cross-session analytics and an editable three-tier reference pricing catalog.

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

Mount it in a client composition that provides `slots`, `sessions`, `uiConversation`, and `locale`. It contributes the Session `conversation.view` entry (`id: 'insights'`) and the `conversation.context.actions` button unconditionally; when `commandUi` is present it registers `/context`; and when `remote`, `remoteAccess`, and `layout` are present it registers the `sidebar.panellist` and `main` entries (`PANEL_ID = 'insights'`) inside `remoteAccess.whenAccess('insights/getOverview', ...)`. No plugin configuration fields exist.

### When to choose it

Choose it to inspect live Session context occupancy and composition, compare turns or steps by latency, cache reuse, and tool time, inspect parent-child agent fleet usage, or review cross-session spend with editable reference pricing overrides. Choose `@deepseek-ai/dsh-client-ui-trajectory` when you need the full event ledger with raw request headers and tool payloads; both tabs read the same Session and can stay enabled together.

### Minimal configuration

```yaml
- id: ui-insights
  name: '@deepseek-ai/dsh-client-ui-insights'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package pairs the client-folded Session `Performance` table with Remote-backed `Context`, `Fleet`, and global `Usage insights` views. Six Conversation Definitions fold the loaded event window into the `insights` view target for the `Performance` table (`stats-step`, `stats-prompt`, `stats-turn-end`, `stats-code-mode`, `stats-compaction`, `stats-event`). Turn and step identity comes from the engine's match Location rather than module state, so history paging and multiple Sessions never cross-attribute events.

| File | Responsibility |
| --- | --- |
| `src/client/index.ts` | Registers locale dictionaries, Conversation Definitions, the `insights` tab, the `ContextMeter` action, `/context`, and access-gated `sidebar.panellist` + `main` entries |
| `src/client/InsightsView.tsx` | Unified Session view switching between `Context`, `Performance`, and `Fleet` sub-views and handling one-shot `insights-tab` focus requests |
| `src/client/ContextAction.tsx` | `conversation.context.actions` button that dismisses the popover and opens `Insights -> Context` |
| `src/client/context/ContextSubView.tsx` | Pressure occupancy gauge, heuristic composition donut, largest-item Trajectory jumps, system/tool disclosures, compaction list, and extension metrics |
| `src/client/fleet/FleetSubView.tsx` | Parent-child agent tree with live status, token totals, cache hit rate, estimated cost, and session navigation |
| `src/client/dashboard/UsageDashboardPage.tsx` | Cross-session KPI cards, range/workspace/model filters, model/workspace/session breakdowns, and tab switch to the pricing catalog |
| `src/client/dashboard/ActivityHeatmap.tsx` | Pure SVG 52-week UTC activity heatmap with keyboard and pointer day drill-down drawer |
| `src/client/dashboard/DailyTrendChart.tsx` | Pure SVG four-bucket stacked token bars overlaid with a monotone cubic cache-hit curve |
| `src/client/dashboard/PricingCatalogPanel.tsx` | Searchable reference pricing table showing source links, verification dates, upcoming scheduled changes, and live override editing persisted through `remote.settings.update('session-insights', { pricingOverrides })` |
| `src/client/dashboard/chart-math.ts` | Pure USD/rate formatting, heatmap week layout, Fritsch-Carlson monotone cubic SVG path builder, and wire-safe override serialization |
| `src/client/dashboard/InsightsPanelIcon.tsx` | Sidebar panel icon using the shared outline icon primitive |
| `src/client/use-insights-resource.ts` | Abortable async loader hook and `RemoteResult` unwrapper retaining previous data across refreshes |
| `src/client/performance/*` | Event definitions, folding, aggregation, compaction rows, totals, formatting, preferences, snapshot builder, and `StatsView` table |
| `src/client/locales.ts` | Complete visible copy in all eight shipped languages (`zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`) |

The `Context` sub-view reads `remote.insights.inspectContext` without sending a model request. The `Fleet` sub-view reads `remote.insights.getFleet` and opens sibling or child sessions through `uiWorkspace.openSession`. Both gracefully report an unavailable notice when the host omits the Remote service or returns `insights/unavailable` or `insights/sqlite-disabled`.

The global `Usage insights` dashboard reads `remote.insights.getOverview`, `remote.insights.getDaySessions`, and `remote.insights.listPricingCatalog`. Pricing edits are enabled only when `useRemoteAccess('settings/update')` is granted and `remote.settings` is present; saving writes the full override list (ordered precedence: user override > official verified > catalog fallback) and immediately refreshes overview cost calculations. Clicking a session row clears the active main panel, opens the session, and switches to `Insights -> Context`.

In the `Performance` sub-view, footer switches control the totals row, non-step event rows, context delta, expand-all state, and context basis (`Latest` versus `Cumulative`), persisted browser-wide. Non-step rows stay hidden until `Show event rows (incl. compaction)` is enabled and are excluded from step sums. Turn cache-hit percentages are token-weighted across steps that reported usage. Scrolling to the top requests one older Session page through shared paging while keeping the first published turn row stationary.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@deepseek-ai/dsh-session-insights`](../../session-query/session-insights/README.md) — derived SQLite aggregator, context inspector, fleet lineage, and three-tier reference pricing catalog.
- [`@deepseek-ai/dsh-client-ui-trajectory`](../../client/ui-trajectory/README.md) — the event ledger this panel borrows its table conventions from.
- [`@deepseek-ai/dsh-session-stats`](../../session/session-stats/README.md) — the host-side session totals the footer vocabulary follows.
- [`docs/subsystems/conversation.md`](../../../docs/subsystems/conversation.md) — how view targets and Definitions assemble.

-----

<a id="model-experience"></a>
## Model Experience

None. Every view and `/context` reads Session events or host-derived projections in the browser; the package registers no tool, prompt section, or model request.

#### KV Cache effect

No effect. The package never constructs a model request and never mutates a prompt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Trimmed windows lose start times.** When the loaded window begins mid-step, first-token, model time, and total time cannot be derived; the row says `start unknown` instead of estimating.
- **Code-Mode dispatches merge by root-call context.** Inner calls carry no turn or step, so each root call opens its own context keyed by the root call id, and the builder merges its dispatches into the step that owns the runner. A window that lost the dispatch start still merges the calls but cannot show their measured duration.
- **Older-page retries are explicit.** A page request reports `prepared`, `exhausted`, or `retry`; when Chat or Trajectory owns the Session's in-flight page, the Insights trigger stays visible instead of marking history exhausted or throwing.
- **No whole-session wall projection.** The totals row substitutes model time + tool time because host projections expose no whole-session wall clock. The tool segment sums paired call durations, so parallel calls can make that split look longer than a non-overlapping wall interval.
- **Late re-deliveries are not turns.** Compaction can restate a pruned tool result under its original turn and step after that turn left the window; a turn with no loaded start, prompt, or end marker is dropped instead of appearing as an empty ghost row.
- **Timing is derived, not sampled.** Total time is the last step's end minus the first step's start; queueing and scheduler waits land in the "rest" segment. The total-time bar draws tool calls as the union of their paired intervals, while the tool column keeps the summed per-call time.
- **Context composition is heuristic.** System prompt, tool schema, and message token shares are estimated from character counts and labeled as heuristic estimates.
- **Reference pricing is advisory.** Spend figures depend on the three-tier pricing catalog (user override, official verified rates with verification dates and links, or optional catalog fallback); unpriced requests remain excluded from cost sums and surfaced explicitly.
- **Prompt images load through the shared image cache.** The pill and its preview resolve durable attachments with `uiConversation.imageUrl`, so the cache owns and revokes the browser URLs per Session binding. A failed read shows a localized failure state with retry. Touch clients open the first image directly on tap.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package evolved from the experimental `client-ui-stats` performance table into the unified native `ui-insights` surface covering Session context, performance, fleet lineage, and global usage analytics with editable reference pricing.

</details>

**Runtime invariant:** No companion is published. Performance state derives from the Session event window, while Context, Fleet, Usage Overview, and Pricing Catalog views read Remote endpoints through explicit abortable requests.
