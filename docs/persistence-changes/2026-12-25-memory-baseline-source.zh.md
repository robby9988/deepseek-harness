---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-25-memory-baseline-source

[English](2026-12-25-memory-baseline-source.md) | 中文

## 概述

新增用于每会话一次及压缩后冻结 MEMORY.md 基线提醒的 memory-baseline 消息来源类型。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

本变更仍保持 Session 格式 V4。当前读取器保留所有既有来源类型和事件字段。已发布的 V4 读取器接受用户消息和开发者消息中的非空未知生产者类型，保留其 instructions 元数据与文本内容，并正常推导模型历史。相同的来源对象也可能出现在队列收件箱或标题请求消息中，不会改变事件判别字段、头部或既有来源语义。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/attribution.spec.ts packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts；pnpm exec vitest run --coverage packages/memory/memory/tests packages/memory/memory-local/tests packages/memory/tool-memory/tests packages/memory/command-memory/tests（全文件 100% 覆盖率）。

<a id="dev-note"></a>
## 开发备注

无。
