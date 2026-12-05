---
kind: upgrade-guide
description: "Cordis effect disposal drains all cleanup and reports multiple failures together."
---

# Cordis effect cleanup failures

English | [中文](guide.zh.md)

## Change

Plugins that compose several cleanup functions with `ctx.effect()` now run every collected cleanup in reverse order, awaiting asynchronous cleanup even after a failure. Previously, the first thrown or rejected cleanup could skip the remaining functions and leave listeners or connections active.

A directly called effect disposer throws a single cleanup failure unchanged. Multiple failures produce an `AggregateError` whose `errors` follows cleanup order. Fiber unload continues to log failures and completes after cleanup settles. Public disposers remain single-shot; a second call does not retry cleanup or join an earlier call.

Failed effect setup keeps its original error. If rollback also fails, Cordis logs an `AggregateError` with the setup failure in `cause` and the cleanup failure in `errors`; multiple cleanup failures are represented by a nested `AggregateError`.

## Migration

1. In plugins that call the disposer returned by `ctx.effect()`, retain and await the first disposal result when cleanup can be asynchronous. Do not use a repeated call as a completion signal.
2. If error handling inspects direct cleanup failures, handle `AggregateError.errors` as well as a single error. Keep each cleanup safe to run after a sibling cleanup has failed.
3. Exercise plugin unload with one throwing cleanup and verify that the other listeners, connections, and persistence handles have finished closing. For setup failures, check the original exception and the associated rollback log separately.
