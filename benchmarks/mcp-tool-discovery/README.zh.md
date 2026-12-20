# MCP 工具发现提示词开销

[English](README.md) | 中文

## 概述

用相同的 50 个合成 MCP 工具比较 `eager`、`on-demand` 与 `search`。基准捕获实际 AgentLoop 请求，以 UTF-8 JSON 字节数衡量其中的系统文本与工具定义，并单独报告仓库的 token 估算。它还在发现与加载后完成一次选定工具的调用。该测量不涵盖提供方 token 用量、任务完成率、网络延迟或 Windows 文件系统行为。

## 目录

- [运行](#run)
- [测量项](#measurements)
- [开发备注](#dev-note)

<a id="run"></a>

## 运行

先按仓库的[构建流程](../../docs/development.zh.md#typescript-project-layout)构建工作区库。在仓库根目录编译工作进程，然后运行此基准：

```sh
node node_modules/tsdown/dist/run.mjs --config-loader native --config benchmarks/tsdown.config.ts --filter mcp-tool-discovery
node node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts benchmarks/mcp-tool-discovery/prompt-cost.bench.ts
```

每种模式都在新的纯 Node 子进程中运行，并设有 30 秒的存活期限。工作进程验证生产包导入解析到已构建的 JavaScript。测试输出全部三份报告及 search/eager、search/on-demand 字节比值；必需的基准通道也会自动发现此案例。

<a id="measurements"></a>

## 测量项

[workload.ts](workload.ts) 固定工具数量与比值预算；[fixture.ts](fixture.ts) 通过生产 MCP 桥接器提供普通的嵌套报表 schema。实际加载器、工具执行管道与 AgentLoop 负责准备请求。合成模型适配器依次搜索、加载一个原始名称，并在后续步骤调用选中的工具；eager 模式直接调用，on-demand 模式从加载开始。

| 字段 | 测量内容 |
|---|---|
| `initial.systemBytes` | 初始请求系统文本的 UTF-8 字节数 |
| `initial.toolSchemaBytes` | 实际工具 schema 数组序列化为 JSON 后的 UTF-8 字节数 |
| `initial.payloadBytes` | JSON `{system, tools}` 的 UTF-8 字节数，包含 JSON 转义与封装 |
| `initial.estimatedTokens` | 现有 token-meter 对系统消息与工具定义的启发式估算；不是提供方用量 |
| `selected` | 能够调用选定工具的请求所对应的同类元数据测量 |
| `requests` / `calls` | 完成的模型请求数与 MCP fixture（测试前置数据）回调数，用于确认实际运行了被测流程 |

在此固定负载中，search 的初始 `payloadBytes` 必须不超过 eager 值的 25%。这是字节数减少 75% 的要求，不是 token 或延迟保证。两种懒加载模式的选定请求都只包含一个已加载的远程定义；发现与加载结果保留在对话历史中，但不计入此元数据测量。服务器指令、资源工具、无关 profile 提示词与提供方特定序列化也不在测量范围内。[所属 Agent Note](../../.agents/notes/implemented/testing/2026-12-06-mcp-discovery-prompt-cost.zh.md) 记录测量方式与限制。

<a id="dev-note"></a>

## 开发备注

无。
