---
kind: upgrade-guide
description: "自定义 Typert 写入方现在要求可写的构建状态，并拒绝并发写入。"
---

# Typert 产物写入方协调工作区输出

[English](guide.md) | 中文

## 变更

使用 `@deepseek-ai/dsh-typert-generator` 的自定义构建此前直接写入包产物，不记录工作区完成状态，也不进行写入互斥。`writeWorkspaceArtifacts()` 与 `writePackageArtifacts()` 现在要求 `.dsh-build` 状态可写，并拒绝活动或遗留的写入锁。在工作区内只写入单个包，会使该工作区的已完成生成记录失效。

## 迁移

1. 允许写入方在工作区根目录创建和修改 `.dsh-build/`。独立包使用自身根目录存放该状态。
2. 对共享同一根目录的写入方串行执行，并在生成结束后再启动产物消费方。消费方读取上一代产物期间，不得发布新一代产物。
3. 在工作区内调用 `writePackageArtifacts()` 写入后，运行完整工作区生成，并将完整产物集传入 `writeWorkspaceArtifacts(root, artifacts)`，再开始消费。仅单个包的产物不能确认完整工作区已完成。
4. 如果中断的进程留下 `.dsh-build/typert-artifacts.lock`，先确认所有写入方均已停止，再移除该锁。清理后重新生成全部工作区产物。
5. 在每个消费方执行之前调用 `const generation = assertWorkspaceArtifacts(root)`，执行之后调用 `assertWorkspaceArtifacts(root, generation)`。两次调用都必须成功；检查失败会使该消费方的结果失效。按需重新生成，再重新运行消费方。

这些检查校验已完成产物的一致性，不判断当前源码声明是否需要重新生成。完成记录的细节与失败恢复方式由[生成器 README](../../../../packages/typert/generator/README.zh.md#artifact-consistency-and-failures)负责说明。
