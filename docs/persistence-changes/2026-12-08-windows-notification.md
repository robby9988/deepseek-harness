---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-08-windows-notification

English | [中文](2026-12-08-windows-notification.zh.md)

## Summary

Adds a self-contained windows-notification notice source for explicitly allowed operating-system notifications forwarded to an existing live Session.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-08-windows-notification
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-todo-reminder-source"
    after: "e310b9d4bd2353c4104dc9fbca5719d930b182115d674c9bcde2e2b0c331e318"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "0da9db8c20f041138c4224ad137eeded3dee914e96c85e81c7fe8341c9541434"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-todo-reminder-source"
    after: "b3434b1bd660708944ae55a6bc1bf134531b528038cca5729ae3052d750469c6"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "0a5dfa9ac3d4f68d4f1d5ab8386483e988444d8f9a08538e50cbdfb6761117e7"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The writer remains Session V4. Existing inputs and source alternatives are unchanged. The new kind discriminator carries a uint32 notificationId, appId, exact decimal Windows createdAt ticks, notice form and bounded summary. Existing readers accept nonempty user/developer source kinds and preserve common notice data; they do not activate a listener or interpret this kind as an approval or a tool call. New readers continue to accept older logs without the source. Unknown-source display/validation therefore remains safe in both directions; no automatic migration, authorization or replayed external side effect is introduced.

<a id="verification"></a>
## Verification

Keyless headless replay: windows-native-reads passed; its log preserves the OCR result and Windows notification source before a second ordinary Agent turn. The focused native-read Loader/notification tests cover source preservation, permission denial/revocation, allowed application filtering and teardown. Root replay of 11 Windows/MCP/checkpoint scenarios passed. Source review confirmed packages/core/session/src/validation.ts validates a nonempty source.kind and does not require a closed user-source enum.

<a id="dev-note"></a>
## Dev Note

None.
