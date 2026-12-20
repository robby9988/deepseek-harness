---
kind: upgrade-guide
description: "DeepSeek Messages 路由以 INVALID_TOOL_ARGUMENTS 报告无效的完整工具参数，默认会重试。"
---

# DeepSeek Messages 工具参数错误

[English](guide.md) | 中文

## 变更

工具调用的完整参数无效，或其 JSON 值不是对象时，DeepSeek Messages 路由会在 LLM 错误 finish 和失败轮次的 `turn/end` 错误中报告 `INVALID_TOOL_ARGUMENTS`。这类错误此前使用 `MALFORMED_RESPONSE`。默认的 normal 重试策略会重试 `INVALID_TOOL_ARGUMENTS`。显式设置了 `retryableCodes` 的提供方配置会保留其列表。

## 迁移

1. 更新对 LLM 错误 finish 或 `turn/end` 错误分类的代码，将 DeepSeek Messages 的无效工具参数识别为 `INVALID_TOOL_ARGUMENTS`。
2. 如需对这类错误重试，请在 DeepSeek Messages 路由显式设置的 `retryPolicy.retryableCodes` 列表中加入 `INVALID_TOOL_ARGUMENTS`。
3. 使用 `ctx.llm.providerRetryPolicy(<provider>)` 检查实际生效的列表。
