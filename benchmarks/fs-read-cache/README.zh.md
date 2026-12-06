# 本地文件读取缓存基准

[English](README.md) | 中文

## 概述

本套件在同一构建中比较关闭与开启 `readCache` 时的重复本地文本读取。三种 provider 工作负载呈现不同文件大小的读取和解码成本；真实 `read` 工具工作负载还包含 registry 执行、路径解析、Schema 检查和结果渲染。每个 worker 都使用私有目录内的合成文件，不调用模型或网络服务。

## 运行

在仓库根目录执行 `node node_modules/pnpm/bin/pnpm.cjs run build:bench` 构建，然后运行 `node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts --no-file-parallelism --maxWorkers=1 benchmarks/fs-read-cache/fs-read-cache.bench.ts`。标准基准运行器将本套件放在串行阶段。收集对照数据时应停止其他构建、测试和基准任务。

每种工作负载运行五对全新 plain-Node worker，顺序交替为 `off/on` 和 `on/off`。worker 会断言生产导入解析到已构建的 `lib` 入口。两种配置使用相同的固定缓存限制和观测逻辑，只有 `readCache` 不同。默认的单次调用报告阶段会在启动时清空 `benchmarks/.dsh-report`，因此再次运行前应保存已有报告。

成功样本和失败 worker 的原始结果会追加到 `benchmarks/.dsh-report/fs-read-cache.jsonl`。摘要包含环境、样本数、最近秩 P50/P95、CPU 观测、内存以及开启与关闭时的延迟比值。共享 HTML 报告包含计时终点和峰值 RSS。每种模式和工作负载的五个缓存冷读样本、五十个相关暖读调用属于探索性测量，不设耗时通过或失败阈值。

## 工作负载

| 工作负载 | 生产入口 | 数据大小 | 每个 worker 的读取次数 |
|---|---|---|---|
| `provider-4k` | 已解析目标上的 `ctx.fs.readText()` | 4 KiB | 一次缓存冷读，随后十次暖读 |
| `provider-64k` | 已解析目标上的 `ctx.fs.readText()` | 64 KiB | 一次缓存冷读，随后十次暖读 |
| `provider-1m` | 已解析目标上的 `ctx.fs.readText()` | 1 MiB | 一次缓存冷读，随后十次暖读 |
| `tool-16k` | 通过原生 `read` 工具执行 `ctx.tools.execute()` | 16 KiB，256 行 | 一次缓存冷读，随后十次暖读 |

每个 ASCII fixture 的每行包含六十三个内容字符和一个换行符。worker 在计时前创建文件，并在两种配置中都保留用于验证的期望字符串。缓存使用 provider 默认值：按保守 UTF-16 文本占用计费的 64 MiB 容量、每个原始文件 2 MiB 的准入上限，以及 1,024 个条目。这些样本只读取一个符合条件的稳定文件，不测量淘汰或并发读取。

每次测量的计时器结束后都会将结果与期望内容比较。随后 worker 通过私有暂存文件和重命名，将原文件替换为长度相同但内容不同的文件，并验证再次读取能看到新内容。修改和验证均不计入报告的读取区间。真实工具在两种模式中都启用 `tools/metrics` 并挂接相同监听器；provider 调用没有工具阶段数据。

## 测量

单次区间从生产读取调用前开始，到获得返回文本或单个工具结果时结束。进程 CPU 使用相同区间。`warmCallSum` 将十个单次区间相加，不包含调用之间的相等性检查和调度，因此不是连续计时的批次。真实工具的原始记录保留六个[流水线指标阶段](../../packages/core/tools/README.zh.md)，独立阶段的分位数不能相加。

基线内存观测在 fixture 创建和插件装配完成后显式 GC。第二次观测在所有测量读取完成后显式 GC，此时组合、缓存、期望 fixture 字符串、最后一个结果、指标和测量记录仍可达。只保留最后一个调用结果，避免人为保留十份完整文件副本。报告保留堆、外部内存和 ArrayBuffer 的绝对观测值及带符号差值；外部内存已经包含 ArrayBuffer，不能将这些计数相加。

峰值 RSS 是 Node worker 从启动到第二次 GC 的高水位，在替换验证、provider 释放和 JSON 输出前取样。它包含导入、装配和中间验证。1 MiB 的期望字符串同时存在于两种模式的内存基线中。这些终点描述仍存活的调用方和 provider 状态，不是稳态泄漏测试。

## 解读

缓存冷读表示全新 worker 的 provider 缓存为空，不会清空操作系统的页缓存。命中仍需承担 provider 的权限和版本检查，因此并非零文件系统 I/O。小文件和首次读取数据始终保留，因为元数据验证的成本可能超过省下的解码成本。provider 延迟不能替代端到端工具延迟。

两种模式运行同一份当前构建；关闭模式不能证明相对旧版本没有额外开销。应在相同的操作系统、文件系统、CPU 和 Node 运行时下比较。Linux 测量不能确立 Windows 存储或延迟目标。[文件系统 provider 参考](../../packages/fs/fs-local/README.zh.md)负责定义缓存准入、失效和权限语义。

[读取缓存决策记录](../../.agents/notes/implemented/architecture/2026-12-06-local-text-read-cache.zh.md)负责说明部署选择及所需的正确性证据。
