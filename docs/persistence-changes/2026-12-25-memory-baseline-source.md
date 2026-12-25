---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-25-memory-baseline-source

English | [中文](2026-12-25-memory-baseline-source.zh.md)

## Summary

Adds the memory-baseline message source kind for frozen once-per-session and post-compaction MEMORY.md baseline reminders.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-25-memory-baseline-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-08-windows-notification"
    after: "d1dfba0a1bdde26507dd63e82b88464fd3a39cfb54ef6a933c594f3a003bdff4"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-08-windows-notification"
    after: "e3ab5e46e11f9c5ce4c2005b9d7f95b96ed6b13112b36bb320416e70f2690364"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-08-windows-notification"
    after: "36a0e7b80fe6300071a13ddc86438660f532768112e039dadab093aeec24b40f"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-08-windows-notification"
    after: "6a877abf18b2fdf320bcceb106da8466d69b1cf518ff00b35c1721f1606f6f57"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

This remains Session format V4. Current readers retain every existing source kind and event field. Released V4 readers accept nonempty unknown producer kinds in user and developer messages, preserve their instructions metadata and text, and derive model history normally. The same source objects may occur in queued inbox or title-request messages without altering event discriminators, headers, or existing source meanings.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/attribution.spec.ts packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts; pnpm exec vitest run --coverage packages/memory/memory/tests packages/memory/memory-local/tests packages/memory/tool-memory/tests packages/memory/command-memory/tests (100% per-file coverage).

<a id="dev-note"></a>
## Dev Note

None.
