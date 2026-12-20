---
kind: upgrade-guide
description: "DeepSeek Messages routes report INVALID_TOOL_ARGUMENTS for invalid completed tool arguments and retry them by default."
---

# DeepSeek Messages tool argument failures

English | [中文](guide.zh.md)

## Change

DeepSeek Messages routes report `INVALID_TOOL_ARGUMENTS` in the LLM error finish and in a failed turn's `turn/end` error when completed tool arguments are invalid JSON or any JSON value other than an object. These failures previously used `MALFORMED_RESPONSE`. The normal retry policy retries `INVALID_TOOL_ARGUMENTS`. A provider configuration that explicitly sets `retryableCodes` keeps its list.

## Migration

1. Update code that classifies LLM error finishes or `turn/end` errors to recognize `INVALID_TOOL_ARGUMENTS` for invalid DeepSeek Messages tool arguments.
2. Add `INVALID_TOOL_ARGUMENTS` to any explicit `retryPolicy.retryableCodes` list for a DeepSeek Messages route that should retry these failures.
3. Check the effective list with `ctx.llm.providerRetryPolicy(<provider>)`.
