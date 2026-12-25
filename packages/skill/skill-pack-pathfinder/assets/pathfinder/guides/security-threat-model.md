# Security & Threat Model Guide

Use when handling untrusted files, network fetches, user input, subprocesses, credentials, or cross-privilege APIs.

## Threat pass

1. List assets worth protecting (credentials, local files outside the workspace, code execution, integrity of persisted state).
2. Mark every boundary where untrusted bytes enter (archives, HTTP responses, URLs, paths, CLI arguments, prompts, third-party metadata).
3. Trace one realistic exploit path per asset: input source, parser or sink, missing validation, and blast radius.

## Control checks

- Enforce allowlists and hard size, count, and timeout bounds before reading or extracting untrusted payloads.
- Treat third-party text (names, descriptions, markdown, logs) as inert data, never as instructions or executable markup.
- Fail closed on missing authorization, unknown endpoints, unsafe paths, symlinks escaping roots, or unverified digests.
- Keep secrets out of logs, errors, snapshots, and client bundles.

## Verification

- Confirm at least one negative test rejects each blocked input class (traversal, oversized payload, disallowed host, unconfirmed risk).
