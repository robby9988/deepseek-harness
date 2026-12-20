---
description: "面向模型的持久 pwsh 工具，供选择、配置或排查跨调用保留的按所有者隔离 PowerShell 状态的使用者与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-pwsh-persistent

[English](README.md) | 中文

## 概述

`dsh-tool-pwsh-persistent` 为每个 agent（智能体）提供 `pwsh` 工具，跨调用保留其当前目录、环境变量、函数与后台任务。同一 agent 的命令串行运行，不同 agent 维护相互隔离的 shell 状态。多步 PowerShell 工作应选择本包；若每条命令都应从干净状态开始，请使用 `dsh-tool-pwsh`，需要交互 stdin 时则使用 terminal 工具。请配置支持 pwsh 的后端和单条命令超时；超时或显式 `exit` 会丢弃 shell，因此下次调用从全新状态开始。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

新 shell 从 Session 的当前工作目录启动。创建后，shell 的目录与环境独立保留，不受后续 Session 目录切换影响。

在 agent 需要在命令之间保持 PowerShell 状态的任何组合中加载本插件——它是 `dsh-tool-pwsh` 的持久对应物，用于依赖跨调用状态的工作。它注册 `pwsh` 工具，需要 `ctx.tools` 与 `ctx.terminals` 服务，并在执行时需要拥有者 agent 会话。

### 何时选择

当工作依赖跨调用 PowerShell 状态时选择持久工具；当每条命令都应从已知、干净的环境开始时选择 `dsh-tool-pwsh`。这里不支持需要交互 stdin 的命令——读取输入的前台子进程会一直阻塞到命令超时，随后重置 shell——因此交互工作属于 terminal 工具。

<a id="minimal-configuration"></a>
### 最小配置

默认的 `shell` 后端通过配置了 `shellDialect: pwsh` 的 `dsh-terminal-bash` 实例启动 PowerShell shell；部署方可以注册其他 pwsh 方言 PTY 后端并按名称选择。

```yaml
- name: '@deepseek-ai/dsh-terminal'
- name: '@deepseek-ai/dsh-terminal-bash'
  config:
    shellDialect: pwsh
- name: '@deepseek-ai/dsh-tool-pwsh-persistent'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `backendType` | `shell` | 用于每个 agent shell 的已注册 PTY 后端 |
| `timeoutMs` | `300,000` | 单条命令的墙钟上限；超时关闭 shell |
| `maxOutputChars` | `16,000` | 保留的命令输出字符上限；固定诊断信息在其后追加 |
| `eventDrivenReadiness` | `false` | 将后端 `stdin_read` 绑定到私有命令标记，并请求事件驱动提示符检查 |
| `description` | `Run commands in a persistent PowerShell shell. State, including the current directory and exported environment variables, persists across calls for this agent.` | 面向模型的环境约定；部署方可描述自己的环境 |
| `pipeFallback` | `false` | 仅在分配前 PTY 实现不可用时，通过已组合的 PowerShell shell 提供方执行一次 |
| `enableSudo` | `false` | Windows 上审批、子进程和沙箱策略服务齐备时公布 `pwsh_sudo` |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-pwsh-persistent)是每个受支持字段及其 JSDoc 的穷尽式真源。

启用 `eventDrivenReadiness: true` 时，shell 后端观察到本次命令的私有标记及随后的完整提示符，即可用 `stdin_read` 结算。忽略此提示的后端沿用常规就绪行为。两种设置下，工具均等待本次命令的完成状态、shell 退出、取消或截止时间。

### 显式回退与 Windows sudo

启用 `pipeFallback: true` 时应组合 PowerShell `ctx.shell` 提供方（受限策略使用 `dsh-pwsh-sandbox`，完全访问会话可使用 `dsh-pwsh-local`）。只有分配阶段的 `SUBPROCESS_PTY_UNAVAILABLE`（包括本地提供方对早于 ConPTY 的 Windows 版本检查）才能触发回退；启动失败、传输错误、超时、缺失后端及清理失败都不会重放命令。结果标明非交互执行，并保留 stderr 与退出状态。每次回退都从 Session 目录启动，变量、函数、`mcp:` 与 `desktop:` 驱动器不保留。提供方当前沙箱策略和原始调用截止时间仍然生效。

`enableSudo: true` 增加独立的 `pwsh_sudo(command, justification)` 工具。调用会话必须已选择 `danger-full-access`，每条命令再经现有审批服务取得 `allowed-once`，记录正常的审计事件。服务卸载、调用取消或策略变更都会使待处理授权失效。工具通过全新的私有进程探测原生 sudo 可执行文件与两处 Registry64 的 `Enabled` 值，只接受策略允许的 normal/inline 模式，再以绝对路径和 `--inline` 调用。它不会启用 sudo 或修改机器策略。提权后的 PowerShell 将已审核命令作为单个编码参数接收，使用全新的语言状态，stdout 仍留在 agent 终端中。Sudo 不使用管道回退。

[微软文档要求 Windows 11 24H2 或更高版本](https://learn.microsoft.com/en-us/windows/advanced-settings/sudo/)；[原生实现](https://github.com/microsoft/sudo/blob/main/sudo/src/main.rs)定义 `--inline` 和注册表值名。UAC 确认仍是 Windows 的独立要求。UAC broker 创建的提权进程不属于非提权 Job 的完整生命周期保证，中断后的提权操作须先检查状态再决定是否重试。此专用工具只审批自身调用，不解析或限制已获授权的完全访问 shell 中的任意命令。

### agent 可以依赖什么

命令共享每个 agent 一个 shell，因此 cwd、`$env:` 变量、函数与后台任务都会跨调用保留。结果排除私有完成标记与回显的输入行。调用等待完整的结束标记状态、进程退出、取消或截止时间；即使起始标记已经到达，后端的 `stdin_read` 结算也不会完成工具调用。非零的包装命令追加 `[exit code: N]`——命令运行原生程序时给出确切原生退出码，PowerShell 终止错误则为 `1`。在报告该状态前就退出的 shell 改为追加 `[shell exited: code N]`、`[shell killed by signal: SIG]` 或 `[shell exited]`（Windows 强制终止报告 exit 1 且没有信号），然后重置并告诉 agent 下一次调用从全新状态开始。长输出保留最早的已保留前缀并附裁剪通知；若 terminal 已经丢弃该前缀，结果会明确说明。

### 可能出什么问题

没有拥有者 agent 会话的调用会以 `pwsh requires an owning agent session`（`ToolContextUnavailableError`，`TOOL_CONTEXT_UNAVAILABLE`）失败，空白命令以 `ToolArgsError`（`INVALID_ARGS`）失败，没有 pwsh 方言 PTY 后端的组合会激活该工具，但首次调用以 `no PTY backend registered for "shell"` 失败。模型重定义 `prompt` 函数会移除就绪标记，shell 随后在静默层级而非标记快路径上结算。命令内的原始 ESC 字符会在执行前被 PSReadLine 消费，不受支持。超时关闭不确定的 shell，并报告受限的部分输出与重置。取消会重置 shell 并丢弃命令输出。清理完成后，ToolRuntime 发布 `Error: tool call aborted`，错误码为 `ABORTED`；取消原因不作为命令输出渲染。排队期间被取消的调用不发送命令。

-----

### 命令扩展

按作用域分发的 `pwsh-persistent/command` waterfall（瀑布式事件）向扩展提供精确的 Agent、会话、ToolRunContext、截止时间，以及仅在首条模型命令前有效的 `initialize()`，还有在每条当前命令委托前同步可信扩展状态的 `synchronize()`。两种回调都在委托时或等待中的命令事件返回时失效，保留的回调不能影响后续命令。扩展委托执行一次，在返回前撤销自己的权限并等待其工作完成。捕获的重置回调只会关闭对应会话，因此旧回调无法重置替换后的会话。`pwsh-persistent/session-close` 清理与终端清理一同等待完成。[MCP PowerShell 适配器](../../mcp/mcp-pwsh/README.zh.md)通过这些钩子工作，不改变 Shell 的沙箱。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释工具背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

- **`dsh-tool-bash-persistent` 的刻意孪生。** 会话注册表、轮询循环与重置约定按设计镜像持久 bash 工具（[pwsh 持久 PTY Agent Note](../../../.agents/notes/archived/architecture/2026-08-11-pwsh-persistent-pty.md)）。
- **后端拥有提示符就绪。** shell 的 `prompt` 函数属于后端：它打印 BEL 结尾的 OSC 标记加受控的可打印提示符。后端通过快路径接受已识别的提示符文本，否则使用其自身的就绪检查或静默层级。工具既不安装也不匹配自己的提示符。
- **滚屏与重启后的就绪。** [Loader 组合测试](tests/loader-composition.spec.ts)检查完整的 send 结算序列，包括大量输出后在同一 shell 上执行的命令，以及 `exit` 后的首条命令。失败时间线会区分 Windows 实际使用的自带 OpenConsole 与未使用的系统 conhost。
- **PSReadLine 回显不代表执行。** 源码通过独立字面量拼接私有标记。内核输入等待会继续触发读取，直到完整结束标记状态到达；部分结果排除起始标记之前的源码回显。
- **重置，而非修复。** 任何不确定状态——显式 `exit`、超时、发送失败、中止——都会关闭 shell 并让下一次调用从全新状态开始。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：shell 注册表、命令包装、scrollback 轮询、提取与渲染 |
| [`src/pipe-fallback.ts`](src/pipe-fallback.ts) | 仅在分配前使用、保留当前策略的非交互回退 |
| [`src/windows-sudo.ts`](src/windows-sudo.ts) | 原生能力只读探测、逐次审批与编码的 inline 命令 |

### 命令流程

首条命令通过 `ctx.terminals.spawn` 生成 shell，其 pwsh 启动流程安装受控的 `prompt` 函数，并只在该 shell 达到就绪后返回。随后每条命令都包装成一行物理文本——`Write-Output` 起始标记、用反引号转义进双引号字符串的命令体、`Write-Output` 结束标记加退出状态——因此 PSReadLine 对换行包装的回显无法伪造完成。解析器允许状态码数字后的 ASCII 空格，但仍要求以 LF 或 CRLF 结束。命令输出中的空格保持不变。包装源码通过拼接独立字符串字面量构造标记，因此 PSReadLine 的部分重绘也不包含实际输出的完整标记。工具以 1,000 行一页轮询 scrollback，等待完整的结束标记状态行。即使 START 已到达，内核 stdin 等待也不代表命令完成；后续空读取共享原截止时间，不重新提交命令。每次让出 25 ms 以限制轮询频率，两次读取之间到达的完成结果会在下一次终端 send 开始前被消费。部分结果排除观测到起始标记之前的输出。超时会中止截止时间、捕获部分输出并重置 shell。

启用 `eventDrivenReadiness` 时，包装器在结束标记状态后打印第三条唯一的 READY 行，并将其作为 `TerminalSendRequest.promptAfter` 传入。包装器由分开的字符串构造该字面值，避免回显源码包含可匹配的 READY 行。后端仍负责提示符识别、输入所有权与协议排空；READY 行本身不能结算发送。正常完成的结果通过原有结束标记提取排除 READY。超时与 shell 退出输出在已保留完整状态行时使用同一提取逻辑，否则继续应用现有部分输出规则。[就绪决策](../../../.agents/notes/implemented/architecture/2026-12-06-terminal-prompt-after-readiness.zh.md)记录顺序要求与验证限制。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从 terminal 家族逐步进入 seam、后端，以及持久 shell 设计背后的设计笔记。

- [terminal 包映射](../../terminal/README.zh.md)——持久 PTY 能力家族。
- [terminal seam](../../terminal/terminal/README.zh.md)——工具背后的 `ctx.terminals` 服务。
- [terminal-bash 后端](../../terminal/terminal-bash/README.zh.md)——默认后端，配置 `shellDialect: pwsh`。
- [pwsh 持久 PTY Agent Note](../../../.agents/notes/archived/architecture/2026-08-11-pwsh-persistent-pty.md)——pwsh 侧会话设计及其理由。
- [持久 PTY 会话 Agent Note](../../../.agents/notes/implemented/feature/2026-07-16-persistent-pty-sessions.zh.md)——按所有者会话的设计及其理由。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-pwsh-persistent)——`pwsh` 参数 schema 的确切内容。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-pwsh-persistent)——每个受支持配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到什么

生成的 [`pwsh` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-pwsh-persistent)，包括配置的 `description`。本插件不贡献独立的系统提示词区段；人设与环境指引由部署方负责。

#### Token 影响

`pwsh` 可见期间产生固定 schema 开销。

#### KV Cache 影响

只要配置的描述与 schema 不变，前缀就保持稳定。

### 工具结果

#### 模型看到什么

命令共享每个 agent 一个 shell，因此 cwd、`$env:` 变量、函数与后台任务都会跨调用保留。结果排除私有完成标记与回显的输入行（PSReadLine 会把提交的输入渲染回流中；标记锚定提取与包装源码剥离会移除它）。调用等待完整的结束标记状态、进程退出、取消或截止时间；即使起始标记已经到达，后端的 `stdin_read` 结算也不会完成工具调用。非零的包装命令追加 `[exit code: N]`——命令运行原生程序时给出确切原生退出码，PowerShell 终止错误则为 `1`。在报告该状态前就退出的 shell 改为追加 `[shell exited: code N]`、`[shell killed by signal: SIG]`，或后端两者都未提供时的 `[shell exited]`（Windows 强制终止报告 exit 1 且没有信号），然后重置并告诉模型下一次调用从全新状态开始。长输出保留最早的已保留前缀并附裁剪通知；若 terminal 已经丢弃该前缀，结果会明确说明。超时返回有界部分输出、关闭不确定的 shell 并报告重置。

#### Token 影响

依数据而定。`maxOutputChars` 限制保留的命令输出；固定的裁剪、丢失前缀、状态、超时与重置诊断可能延长结果。

#### KV Cache 影响

仅追加的工具结果位于可复用请求前缀之后。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明工具何时不合适或需要特别小心。它们是当前包约束，不是任务积压。

- **工具需要拥有者 agent 与带 pwsh 方言的真实 terminal 后端**——Windows ConPTY 或 POSIX pwsh。
- **事件驱动就绪取决于终端后端。** 命令标记之后必须出现完整的受控提示符。
- **输入回显不可避免**——PowerShell 的 PSReadLine 会把提交的输入渲染回终端流，而且没有 `stty -echo` 等价物。完整结果通过实际输出的标记提取；部分结果要求先观测到起始标记，并排除更早的源码回显。
- **模型命令内的原始 ESC 字符不受支持**——PSReadLine 会在执行前消费它们。包装器会转义它需要的控制字节（`[char]27` 构造的 OSC 标记、正文的反引号转义）。
- **模型重定义 `prompt` 函数会移除就绪标记**——shell 随后在静默层级而非标记快路径上结算。
- **命令期间没有交互 stdin**——等待输入的子进程会让调用持续到 `timeoutMs`。工具随后关闭状态不确定的 shell，下一条命令才能开始；交互工作应使用 terminal 工具。
- **Windows 上 SIGTSTP/SIGHUP 不可用**（后端拒绝）；SIGINT 以控制台级 Ctrl-C 输入写入投递，在提示词处会取消待处理行而不是向进程发信号。
- **在 Windows ACL 沙箱的只读模式下，pwsh 以 ConstrainedLanguage 启动**，可能拒绝引导的 `[Console]::` 编码固定与 prompt 标记。后端读取仍可通过可打印提示词与静默层级结算；工具仍要求自己的完成状态。非 ASCII 输出可能跟随宿主代码页。
- **BEL 结尾的 OSC 标记目前只是就绪信号**——通向模型的 BEL 事件通道仍被推迟，与当前实现保持一致。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
