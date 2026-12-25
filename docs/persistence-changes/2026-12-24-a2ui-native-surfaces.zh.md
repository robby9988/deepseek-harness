---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-24-a2ui-native-surfaces

[English](2026-12-24-a2ui-native-surfaces.md) | 中文

## 概述

为声明式 A2UI 界面接缝新增 `a2ui/create`、`a2ui/update` 与 `a2ui/delete` 会话事件、`a2ui-action` 消息来源以及 `a2uiSurfaces` 会话投影。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

`SESSION_FORMAT_VERSION` 保持 V4，既有判别字段含义不变。不认识新事件类型的读取方会拒绝解释包含它们的日志，而不是静默跳过必需事件，因此不会重建出错误的会话；认识它们的读取方按正常方式读取，且所有 payload 都是无损 JSON。注入的动作在其产出包缺失时通过 `@persistenceAttribution` 保留 `a2ui-action` 消息来源。

<a id="verification"></a>
## 验证

`pnpm run verify-persistence-changes` 退出 0，`gen-persistence-catalog` 重新生成的 `packages/core/session/src/known-event-types.ts` 包含这三个事件类型，A2UI 规格在真实投影注册表上折叠 create、update 与 delete。

<a id="dev-note"></a>
## 开发备注

无。
