---
kind: upgrade-guide
description: "pi-ai HTTP failures now use the response status and retain request identifiers and Retry-After for recovery."
---

# pi-ai failures retain HTTP response metadata

English | [中文](guide.zh.md)

## Change

On fetch-capable pi-ai transports, failed requests now retain `status`, `requestId`, and `providerRetryAfterMs` when available. Previously, classification depended on rendered text: a gateway 5xx quoting authentication, quota, invalid-request, or context errors could receive the wrong recovery decision. These responses now use `SERVER`; actual 401/403 responses remain `AUTH`. Unclassified failed statuses use `HTTP_<status>` instead of a text-derived code. The [adapter reference](../../../../packages/llm/llm-pi-ai/README.md#failures-and-recovery) lists the classifications and supported transports.

The existing retry executor now receives the provider's `Retry-After`. It stops when that wait exceeds the configured delay ceiling. Native transports without fetch support and errors inside successful HTTP streams retain text classification. Credentials, replay signatures, Session formats, and historical Session files require no migration.

## Migration

1. Review explicit `retryPolicy.retryableCodes` lists on pi-ai routes. Include `SERVER` when gateway 5xx responses should be retried; do not route recovery by parsing `failure.message`.
2. Review `retryPolicy.backoff.maxDelayMs` for endpoints that send `Retry-After`. A provider wait above this ceiling terminates the attempt instead of using a shorter local delay.
3. Update failure consumers that compare entire objects or classify unknown statuses. Preserve the optional metadata fields and handle `HTTP_<status>` as a non-retryable code unless the route explicitly permits it.
4. Confirm a controlled gateway 5xx produces `failure.code: SERVER` with its actual `failure.status`; confirm a 429 with a non-empty request identifier and an allowed `Retry-After` retains both fields in `assistant/attempt` and `llm/retry` events.
