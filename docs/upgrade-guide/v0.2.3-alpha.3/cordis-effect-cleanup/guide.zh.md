---
kind: upgrade-guide
description: "Cordis effect 的 dispose 会执行完所有清理，并集中报告多个失败。"
---

# Cordis effect 清理失败

[English](guide.md) | 中文

## 变更

通过 `ctx.effect()` 组合多个清理函数的插件现在会按逆序执行所有已收集的清理，即使某项失败，也会等待异步清理完成。此前，第一个抛出或拒绝的清理可能跳过其余函数，导致监听器或连接仍然活跃。

直接调用 effect 的 dispose（资源释放）函数时，单个清理失败会原样抛出。多个失败会产生 `AggregateError`，其中 `errors` 按清理顺序排列。fiber 卸载仍会记录失败，并在清理完成后结束。公开的 dispose 函数仍只执行一次；第二次调用不会重试清理，也不会等待先前的调用。

effect 初始化失败时保留原始错误。如果回滚也失败，Cordis 会记录一个 `AggregateError`，其 `cause` 为初始化失败，`errors` 包含清理失败；多个清理失败由嵌套的 `AggregateError` 表示。

## 迁移

1. 在调用 `ctx.effect()` 返回的 dispose 函数的插件中，如果清理可能是异步的，应保留并等待第一次调用的结果。不要将重复调用用作完成信号。
2. 如果错误处理会检查直接清理的失败，除单个错误外，还应处理 `AggregateError.errors`。确保每个清理函数在同组清理失败后仍能安全执行。
3. 用一个会抛错的清理函数测试插件卸载，并确认其余监听器、连接和持久化句柄均已完成关闭。对于初始化失败，分别检查原始异常及其关联的回滚日志。
