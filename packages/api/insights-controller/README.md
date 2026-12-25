---
description: "Remote owner of the insights namespace for browser usage and cost surfaces: wire-validated overviews, day listings, context inspection, fleet lineage, and the pricing catalog, with typed failures and per-session access control."
kind: "package-reference"
---

# Insights Controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-api-insights-controller` exposes the generated `ctx.remote.insights` namespace for browser surfaces that show session usage and cost. It answers usage and cost overviews, day session listings, single-session context inspections, fleet lineage trees, and the effective pricing catalog from `ctx.sessionInsights`, validating every request before the service runs and translating every service failure into a typed Remote code. The namespace stays registered when the insights service is absent and then reports how to complete the composition. Non-owner callers reach the two session-addressed reads only per Session through `remoteAccess`.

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

Mount this package as a Loader entry beside the session and settings controllers in a profile that serves browser insights surfaces. The Web bundle mounts it in `cordis.patch.yml` together with the `session-insights` service; a composition that omits the service still gets a registered namespace that answers `insights/unavailable`, so a missing provider is a named configuration error rather than an unknown endpoint.

### Methods

| Method | Resource | Returns |
|---|---|---|
| `getOverview(request?, signal?)` | `global` | The usage and cost overview of one reporting window |
| `getDaySessions(request, signal?)` | `global` | The sessions with a request on one UTC day |
| `inspectContext(sessionId, options?, signal?)` | `session` | The current context composition of one session |
| `getFleet(sessionId, signal?)` | `session` | The lineage tree around one session and its rollup |
| `listPricingCatalog(options?)` | `global` | The effective pricing catalog under the live overrides |

The request and result DTOs are the session-insights client types, re-exported from `@deepseek-ai/dsh-api-insights-controller/types`; [`session-insights`](../../session-query/session-insights/README.md) owns their fields.

### Validation and failures

Every request passes a wire schema before the service runs: a day or range day must be `YYYY-MM-DD`, `nowMs` a non-negative integer, `topItemsLimit` a non-negative integer, `sessionId` a non-empty string, and a catalog override a key with non-negative rates. A violation answers `insights/invalid-request` with the validator's `issues` and the service is never called. Service failures keep their message under a matching code: `insights/sqlite-disabled` when the derived index is configured `openAt: never`, `insights/invalid-request` for an inverted window, `insights/session-not-found` with the `sessionId` for an unknown session, and `insights/database-failed` when the index cannot open or answer. An absent provider answers `insights/unavailable` with the composition to complete. Any other failure, including a duplicate contributor registration no read can address, is `gateway/internal`; the original error stays attached as the in-process `cause` and nothing else about it crosses the wire.

An aborted `signal` answers `gateway/cancelled` and never reaches the service; a call whose signal aborts while the service runs answers `gateway/cancelled` instead of a result.

### Access control

The owner calls every method. The two session-addressed reads declare the `session` resource, so `remoteAccess` decides them per Session: a non-owner caller needs a `session` binding listing `insights/inspectContext` or `insights/getFleet`, and a non-string or empty `sessionId` is refused as `resource-invalid` before any policy runs. The three global reads touch the `global` resource and need a `global` binding listing their actions. A refused call never reaches the service.

### Pricing overrides through Settings

`staleAfterDays` and `pricingOverrides` are volatile Config fields of the `session-insights` Loader entry, so a browser edits them through the settings namespace rather than through this one: `ctx.remote.settings.update`, `replace`, or `mutate` with `ns` set to the `session-insights` entry id. The settings service stores the value in the profile patch and the Loader re-applies it to the running service, so the next `insights.getOverview`, `getDaySessions`, `getFleet`, or `listPricingCatalog` call reports costs recalculated under the new price, including for earlier requests. The spec [`insights-pricing-override.host.spec.ts`](tests/insights-pricing-override.host.spec.ts) proves this path over a real Loader tree.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The controller is a thin owner: it holds no state and computes nothing of its own. [`src/index.ts`](src/index.ts) registers the namespace through `TypertRemoteService` without injecting `ctx.sessionInsights`, resolves the service through `ctx.get` at each call, and routes every read through one helper that checks cancellation before and after the service call and maps failures. The `@Remote({ resources: { session: ... } })` readers hand the Gateway the first argument as the Session identity, which is what makes the per-session decision possible before the service activates anything. [`src/types.ts`](src/types.ts) merges the `insights/*` codes into `RemoteErrorDetailsMap` and re-exports the client DTOs, so the Client compilation face needs only the package's `./types` and `./remote` exports.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session insights](../../session-query/session-insights/README.md) — the service behind the namespace: queries, pricing tiers, and the contributor seam.
- [Settings controller](../settings-controller/README.md) — the namespace that edits the `session-insights` entry's volatile fields.
- [Remote access](../remote-access/README.md) — roles, bindings, and policies that decide non-owner calls.
- [Gateway](../gateway/README.md) — how Remote calls, cancellation, and failures travel between Client and Host.

-----

<a id="model-experience"></a>
## Model Experience

None, as the insights namespace reads derived session statistics and registers no prompt, tool, or session event.

#### KV Cache effect

None; answering an insights call sends no model request and alters no request already in flight.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when this package is a poor fit. They are current package constraints.

- **Read-only namespace** — pricing overrides are edited through the settings namespace, not here; this package exposes no write method.
- **No stream or cache** — every call runs the service query again; the controller keeps no result cache and forwards no change events.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
