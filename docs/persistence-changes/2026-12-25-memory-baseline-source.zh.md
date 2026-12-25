---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-25-memory-baseline-source

[English](2026-12-25-memory-baseline-source.md) | 中文

## 概述

新增用于每会话一次及压缩后冻结 MEMORY.md 基线提醒的 memory-baseline 消息来源类型，并记录 a2ui/update 事件新增的可选 lastAction 字段。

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
## 兼容性

本变更仍保持 Session 格式 V4。当前读取器保留所有既有来源类型和事件字段。已发布的 V4 读取器接受用户消息和开发者消息中的非空未知生产者类型，保留其 instructions 元数据与文本内容，并正常推导模型历史。相同的来源对象也可能出现在队列收件箱或标题请求消息中，不会改变事件判别字段、头部或既有来源语义。a2ui/update 事件的 lastAction 字段为可选增量字段，旧记录缺失该字段时回放行为不变，旧读取器也会安全忽略该字段。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/attribution.spec.ts packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts；pnpm exec vitest run --coverage packages/memory/memory/tests packages/memory/memory-local/tests packages/memory/tool-memory/tests packages/memory/command-memory/tests（全文件 100% 覆盖率）。

<a id="dev-note"></a>
## 开发备注

无。
