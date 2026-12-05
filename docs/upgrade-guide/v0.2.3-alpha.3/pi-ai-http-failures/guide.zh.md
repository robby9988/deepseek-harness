---
kind: upgrade-guide
description: "pi-ai HTTP 失败现在按响应状态分类，并保留请求标识与 Retry-After 供恢复使用。"
---

# pi-ai 失败保留 HTTP 响应元数据

[English](guide.md) | 中文

## 变更

在支持 fetch 的 pi-ai 传输上，失败请求现在会保留可用的 `status`、`requestId` 与 `providerRetryAfterMs`。此前分类依赖渲染后的文本：网关 5xx 引用认证、配额、无效请求或上下文错误时，可能导致错误的恢复决策。这些响应现在使用 `SERVER`；实际 401/403 响应仍为 `AUTH`。未单独分类的失败状态使用 `HTTP_<status>`，不再使用从文本推导的错误码。[适配器参考](../../../../packages/llm/llm-pi-ai/README.zh.md#failures-and-recovery)列出分类规则与支持的传输。

现有重试执行器现在会收到提供方的 `Retry-After`。当等待时间超过配置的上限时，执行器停止重试。不支持 fetch 的原生传输与成功 HTTP 流内部的错误保留文本分类。凭据、回放签名、Session 格式与历史 Session 文件不需要迁移。

## 迁移

1. 检查 pi-ai 路由上显式配置的 `retryPolicy.retryableCodes` 列表。需要重试网关 5xx 响应时，应包含 `SERVER`；不要通过解析 `failure.message` 决定恢复行为。
2. 对返回 `Retry-After` 的端点，检查 `retryPolicy.backoff.maxDelayMs`。提供方要求的等待时间超过此上限时，本次尝试终止，不会改用更短的本地等待时间。
3. 更新按完整对象比较失败或分类未知状态的消费者。保留可选元数据字段，并将 `HTTP_<status>` 作为不可重试错误码处理，除非路由明确允许重试。
4. 确认受控网关 5xx 产生 `failure.code: SERVER` 及实际 `failure.status`；确认带非空请求标识且 `Retry-After` 在允许范围内的 429，将这两个字段保留在 `assistant/attempt` 与 `llm/retry` 事件中。
