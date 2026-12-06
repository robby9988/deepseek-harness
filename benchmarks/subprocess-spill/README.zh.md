# 本地子进程 spill 基准

[English](README.md) | 中文

## 概述

本套件在同一构建中比较关闭与开启 `asyncSpill` 时的本地子进程输出收集。真实 Node 子进程向生产 provider 输出二十 MiB，provider 保留有界尾部和完整 spill 文件。报告分开呈现子进程启动与输出传输，并包含事件循环观测、worker CPU 和内存。不使用模型、网络服务或限速 producer 模拟工作。

## 运行

在仓库根目录执行 `node node_modules/pnpm/bin/pnpm.cjs run build:bench` 构建，然后运行 `node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts --no-file-parallelism --maxWorkers=1 benchmarks/subprocess-spill/subprocess-spill.bench.ts`。标准运行器将本文件放在串行阶段。收集样本时应停止其他构建、测试和基准任务。

五对全新 worker 交替按 `off/on` 和 `on/off` 顺序执行。在 plain Node 中，生产包导入必须解析到已构建的 `lib` 入口。两种模式运行相同观测并使用固定收集设置，只有本地 provider 的 `asyncSpill` 开关不同。每个由父进程持有的临时目录包含一个 worker 的完整 spill，并在 worker 退出后移除，失败路径也会清理。

成功样本和失败 worker 的原始结果会追加到 `benchmarks/.dsh-report/subprocess-spill.jsonl`，随后写入摘要及开启与关闭时的传输比值。共享 HTML 报告包含启动、传输和峰值 RSS。默认单次调用报告阶段会在启动时清空报告目录，因此再次运行前应保存已有证据。P50/P95 使用最近秩；每种模式只有五个样本，因此 P95 是最慢的观测值。不设置耗时阈值。

## 工作负载

子进程向 stderr 写入 `READY`，然后等待 stdin 上的 `GO` 和 EOF。随后它通过每次十六 KiB 的应用写入，精确输出二十 MiB，并遵守 stdout 背压。每个分块具有唯一十进制前缀和固定 ASCII 内容。操作系统可能在 provider 读取前合并或拆分这些写入。provider 保留六十四 KiB 尾部，允许四十 MiB 的完整 spill，并将 `asyncSpillBufferBytes` 固定为六十四 KiB。

本地子进程 provider 自行选择正常的平台进程隔离路径。基准只将 spill 目录改到私有 fixture 目录，不强制使用测试 backend，不修改公开子进程请求，也不测量 SSH helper。worker 自身的三十秒取消期限为父进程的六十秒期限预留清理时间。清理会终止仍存活的受管工作，等待 `waitForExit` 并释放组合；仅凭父进程的硬超时不能证明子进程树已经停止。

计时和内存观测结束后，worker 检查退出结果、精确字节数、有界尾部、文件长度和完整 SHA-256 摘要。期望字节逐块生成，spill 摘要使用有界读取流。验证不会将整个二十 MiB 文件读入单个字符串或缓冲区。

## 测量

| 区间 | 起点 | 终点 |
|---|---|---|
| 启动 | `ctx.subprocess.spawn()` 调用前 | 父进程收到完整 `READY` 消息 |
| 传输 | 发送 `GO` 并关闭 stdin 前 | `running.done` 已完成且可通过 `readFrom(0)` 获得有界尾部 |

传输区间包含真实子进程输出、操作系统管道传输、provider 收集、spill 完成以及有界尾部解码。进程 CPU 覆盖相同区间，不包含子进程 CPU。fixture 创建、插件装配、计时器准备、摘要验证、显式 GC 和清理都不计入这两个区间。两种模式都不调用 `fsync`，因此完成表示输出已收集且 spill 文件已关闭，不代表已完成持久化存储刷新。

`monitorEventLoopDelay` 使用一毫秒分辨率。准备计时器和排空最后的待执行计时器均发生在传输计时区间外；原始观测保留直方图样本数、P50、P95 和最大值。事件循环利用率仅覆盖传输区间。直方图值描述包括主机资源竞争与 GC 在内的调度延迟，不能证明单次回调阻塞时间的绝对上限。

内存报告保留启动前和传输后的 post-GC 堆、外部内存和 ArrayBuffer 观测值，以及带符号差值。第二次观测时，组合、子进程 handle 与 collector、有界结果和测量记录仍可达。外部内存包含 ArrayBuffer。另一个五毫秒观测器记录传输期间的分配最大值；这些只是采样值，回调延迟可能遗漏瞬时峰值。

峰值 RSS 是 Node worker 从启动到传输后 GC 的高水位，在完整文件摘要校验、provider 释放和 JSON 输出前取样。它包含导入、装配和仍存活的结果，不包含 producer 子进程的内存。保留量差值描述仍存活的终点状态，而非泄漏速率。验证分配不属于这些报告的内存终点。

## 解读

现有同步路径已经保留有界尾部和完整 spill。本对照测量异步写入与背压的权衡，包括可能产生的吞吐量或 CPU 成本。同一构建的开关对照不能证明相对旧版默认实现没有额外开销。结果取决于主机文件系统和操作系统缓存；Linux 结果不能确立原生 Windows 性能。

[本地子进程参考](../../packages/subprocess/subprocess-local/README.zh.md)负责定义进程隔离、spill 失败、取消和完成语义。固定工作负载不测量磁盘写满、spill 容量耗尽、stderr 洪泛、并发子进程或 SSH 传输。

[异步 spill 决策记录](../../.agents/notes/implemented/architecture/2026-12-06-asynchronous-subprocess-spill.zh.md)负责说明部署选择及所需的正确性证据。
