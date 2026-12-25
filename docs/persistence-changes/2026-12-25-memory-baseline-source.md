---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-25-memory-baseline-source

English | [中文](2026-12-25-memory-baseline-source.zh.md)

## Summary

Adds the memory-baseline message source kind for frozen once-per-session and post-compaction MEMORY.md baseline reminders, and records the optional lastAction field on a2ui/update events.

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
  - root: "event:a2ui/update"
    previous: "2026-12-24-a2ui-native-surfaces"
    after: "4fe9164af1ffdc7c2ef6e4809974b53d1c55a4bf1c572d422414886b8c5b3135"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-24-a2ui-native-surfaces"
    after: "d2dc9cf208553f156f353adc81d03a51e2dcb1511f04edfe0250bae378525857"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-24-a2ui-native-surfaces"
    after: "3a4c438f06bddf7f0478f85e4a4cca7c5d0147ecacdcdd9df7fd8551921cd5ef"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-24-a2ui-native-surfaces"
    after: "0434cf18ede676d1a39ecb8eee5c47796cfb2aa32277f91a2307bd1cbfbbe3aa"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-24-a2ui-native-surfaces"
    after: "6700b1e7598785dc67f06988c47989877217089470c54157e4c21e04be468d80"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

This remains Session format V4. Current readers retain every existing source kind and event field. Released V4 readers accept nonempty unknown producer kinds in user and developer messages, preserve their instructions metadata and text, and derive model history normally. The same source objects may occur in queued inbox or title-request messages without altering event discriminators, headers, or existing source meanings. On a2ui/update events, lastAction is optional, so earlier records without it replay identically and older readers safely ignore the additive field.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/attribution.spec.ts packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts; pnpm exec vitest run --coverage packages/memory/memory/tests packages/memory/memory-local/tests packages/memory/tool-memory/tests packages/memory/command-memory/tests (100% per-file coverage).

<a id="dev-note"></a>
## Dev Note

None.
