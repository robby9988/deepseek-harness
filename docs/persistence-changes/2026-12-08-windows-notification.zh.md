---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-08-windows-notification

[English](2026-12-08-windows-notification.md) | 中文

## 概述

为明确允许的操作系统通知增加独立的 windows-notification notice 来源，转发目标仅为已存在且存活的 Session。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

写入方保持 Session V4。已有输入与其他来源分支不变。新增 kind 判别值携带 uint32 notificationId、appId、精确十进制 Windows createdAt 时钟值、notice form 和有界 summary。已有读取器接受非空的用户／开发者 source kind 并保留通用通知数据，不会因此启动监听器，也不会把此来源解释为审批或工具调用。新读取器继续接受不含此来源的旧日志，因此未知来源的显示与验证在双向均安全；不引入自动迁移、授权或外部副作用重放。

<a id="verification"></a>
## 验证

无密钥 headless 回放 windows-native-reads 已通过；日志在第二轮普通 Agent 执行之前保留 OCR 结果及 Windows 通知来源。原生读取 Loader／通知定向测试覆盖来源保留、权限拒绝／撤销、允许应用过滤和清理。主代理回放的 11 个 Windows／MCP／检查点场景全部通过。源码审查确认 packages/core/session/src/validation.ts 校验非空 source.kind，不要求用户来源属于封闭枚举。

<a id="dev-note"></a>
## 开发备注

无。
