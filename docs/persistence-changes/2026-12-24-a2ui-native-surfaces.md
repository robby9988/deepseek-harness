---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-24-a2ui-native-surfaces

English | [中文](2026-12-24-a2ui-native-surfaces.zh.md)

## Summary

Add the `a2ui/create`, `a2ui/update`, and `a2ui/delete` Session events, the `a2ui-action` message source, and the `a2uiSurfaces` Session projection for the declarative A2UI surface seam.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-a2ui-native-surfaces
baseline: false
changes:
  - root: "event:a2ui/create"
    previous: null
    after: "04f86570d52071c92a8f1130dc140f67e3bd585481c1e3fb371019acaf982c74"
    decision: same-version
  - root: "event:a2ui/delete"
    previous: null
    after: "cb1e05def9e1a09e03819ef7c1421de54b2a93f0a3dec266abdab3a44e694f0c"
    decision: same-version
  - root: "event:a2ui/update"
    previous: null
    after: "784daaa191a85dc40078fc0522bb50820ef3536e358af8734c894ad8aef5960a"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-08-windows-notification"
    after: "b4fd8f91cf147710e60930f0352f923bc7ed309a84057892001dff45d76dbd42"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-08-windows-notification"
    after: "f0e37d57242ea08437a00ab9fd0726f4b91c55bf82e8103f25c61d4b1ac5153b"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-08-windows-notification"
    after: "edcafe2704a7875bae1a79e7e68022b50913b7d5ab16d24ab1b226859f427868"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-08-windows-notification"
    after: "23ca21cf8891c7214af7b584219c6a1c5b27513d0e3196a94cb9d4a3cb1be6b9"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

`SESSION_FORMAT_VERSION` stays at V4 and no existing discriminator changes meaning. A reader that does not know the new event types refuses to interpret a log containing them instead of silently skipping a required event, so no wrong session is reconstructed; a reader that knows them reads them normally, and every payload is lossless JSON. A steered action keeps its `a2ui-action` message source through `@persistenceAttribution` when the producing package is absent.

<a id="verification"></a>
## Verification

`pnpm run verify-persistence-changes` exits 0, `gen-persistence-catalog` regenerates `packages/core/session/src/known-event-types.ts` with the three event types, and the A2UI specs fold create, update, and delete against the real projection registry.

<a id="dev-note"></a>
## Dev Note

None.
