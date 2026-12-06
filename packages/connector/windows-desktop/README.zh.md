---
description: "配置可选的 Windows 桌面访问：已打开的 Office 文档、HTML 与文件剪贴板数据、受限系统查询。了解审批、工作进程恢复和原生验证。"
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

[English](README.md) | 中文

## 概述

读取已打开的 Excel 工作簿（包括未保存的修改），并提取已打开 Word 文档的标题。查询 Windows 进程、前景窗口、硬件和网络配置，无需运行任意命令。可选写入功能在审批后填充 Excel 区域、保存经典 Outlook 草稿，或准备 HTML 与文件列表剪贴板内容。每个 Agent 使用独立 PowerShell 进程；中断会丢弃其文档引用，但不会关闭用户的应用程序。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将这个可选插件与现有工具服务、本地 Windows 子进程实现一起挂载。插件在 POSIX 执行环境中不注册任何工具。加载时探测 Office 注册信息，省略未安装应用的工具；安装 Office 后需要重新加载。基于文件的 Office 处理仍可使用 [Office kit](../../document/office-kit/README.zh.md)。

```yaml
- id: windows-desktop
  name: '@deepseek-ai/dsh-windows-desktop'
  config:
    enableMutations: false
```

工作进程默认使用内置的 `powershell.exe`；`executable` 可选择 Windows 上的 Windows PowerShell 5.1 或 PowerShell 7。它需要用户的交互会话以及访问目标应用的权限。它以子进程实现提供的桌面权限运行，位于受限令牌 PowerShell 沙箱之外。启用本插件会授予超出工作区文件系统范围的桌面读取权限。

### 设置与审批

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-windows-desktop)列出了全部可接受设置。这些限制作用于数据获取和完整 JSON 消息，独立于后续模型输出保留策略。

| 设置 | 默认值 | 作用 |
|---|---|---|
| `enableMutations` | `false` | 显示写入工具；每次写入仍然请求宿主审批。 |
| `timeoutMs` | `15000` | 限制一次已分发请求的耗时，包括工作进程启动。 |
| `shutdownTimeoutMs` | `5000` | 限制等待确认受管理进程范围退出的耗时。 |
| `maxItems` | `200` | 限制列表项数量以及扫描的 Word 段落数。 |
| `maxCells` | `10000` | 限制 Excel 区域的单元格数量。 |
| `maxTextChars` | `32768` | 限制输入字段和单个单元格文本长度。 |
| `maxResultBytes` / `maxRequestBytes` | `262144` | 限制完整 UTF-8 响应/请求帧的字节数。 |

审批发生在每个写入工具的执行函数内。审批服务或通道缺失、拒绝或取消都会阻止分发。卸载插件会取消待处理的审批请求，阻止对应写入分发，即使审批答复稍后才到达也一样。卸载或替换审批服务也会取消使用该服务的写入，包括已获批准但仍排在读取后等待的请求；桌面读取工具保持可用。旧服务的迟到答复不能授权新操作。现有审批服务将请求和决策记录到 Session。Excel 编辑、Outlook 草稿和剪贴板写入分别请求审批；它们均不接受模型提供的 `approved` 参数。

### 已连接文档与剪贴板内容

读取或写入前先列出 Excel 或 Word 文档。返回的每个 id 属于该 Agent 及其工作进程。同一应用再次列举会替换原有 id；工作进程重启或文档关闭后需要重新列举。连接器使用 ROT 注册的实例，它可能与前景实例不同。注册探测成功并不代表应用正在运行；实例不可用时会返回可操作的错误说明。

Excel 读取返回原始 `Value2` 值，包括日期的序列数值。写入要求尺寸精确匹配的矩形矩阵，只接受字面 JSON 标量值；在赋值前拒绝类似公式的字符串、只读工作簿和含合并单元格的区域。写入不调用 `Save`，`saved:false` 描述的是该操作，不保证阻止 Office AutoSave 或用户自行保存。Excel 事件和重新计算可能运行。Word 大纲最多扫描 `maxItems` 个段落，并通过 `truncated` 明示结果不完整；文本截断不会拆开 UTF-16 代理对。

Outlook 在保存草稿前明确选择纯文本格式，不发送邮件；默认草稿文件夹可能与用户邮件服务同步。HTML 剪贴板写入要求纯文本备用内容，并使用 UTF-8 字节偏移。文件剪贴板写入携带现存本地文件的绝对路径，不是文件句柄或内容。生成文件列表前，连接器会检查驱动器和每个路径分段，拒绝映射的网络驱动器和重解析点，包括符号链接和 junction。检查只反映准备时的路径；接收应用稍后使用剪贴板时会重新解析这些路径。连接器不会粘贴、按键或投递消息；工作进程退出后剪贴板内容仍可用。

### 失败与恢复

已分发请求发生超时、取消、响应格式错误或传输失败时，会停止受影响的工作进程，并等待其受管理进程范围退出。非法 UTF-8 会作为协议错误处理，不会被替换成文本后作为成功结果返回。取消排队中的请求会阻止分发，不会中断正在执行的读取。工作进程终止后的下一次请求启动新进程。可能已分发的写入报告 `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`；重试前必须检查目标。写入不会自动重试或回滚。无法确认工作进程退出时，禁止该工作进程的后续请求，并报告 `WINDOWS_DESKTOP_CLEANUP_FAILED`。

连接器不会关闭已连接的 Office 应用，也不会修改全局 `DisplayAlerts` 设置。[本地子进程实现](../../subprocess/subprocess-local/README.zh.md)负责 Job Object 支持、环境变量清理、终止以及其文档明确的隔离降级；本插件不会提升这些保证。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

宿主验证工具参数、取得审批，再向 Agent 专属的 STA 工作进程发送 JSON 行。简短的编码引导程序从 stdin 读取固定脚本，避免 Windows 命令行长度限制。脚本只接受固定操作和 CIM 字段投影。COM 与前景窗口访问使用小型进程内 .NET 互操作定义；不需要额外的 C++/Rust 构建工具、内核驱动或原生包。

JSON 解码保留字符串，包括看起来像时间戳的文本。有相应参数时使用 `ConvertFrom-Json -DateKind String`，否则使用互操作类型中的框架 JSON 读取器。兼容路径在工作进程启动时初始化该类型；较新的 PowerShell 版本推迟到桌面操作需要时再初始化。

工作进程在调用之间保留精确的文档 COM 引用，并在每次操作后释放临时引用。现有持久 PowerShell 工具保持独立：其交互式 PTY 和用户命令不承载桌面协议或文档状态。插件和 Agent 销毁时会等待工作进程终止，再释放拥有的资源。

| 源码 | 职责 |
|---|---|
| [tools.ts](src/tools.ts) | 工具 Schema、参数限制和强制写入审批。 |
| [worker-client.ts](src/worker-client.ts) | 串行请求、字节限制、截止时间与进程恢复。 |
| [script.ts](src/script.ts) | 白名单内的 Office、剪贴板和 CIM 操作。 |
| [clipboard.ts](src/clipboard.ts) | CF_HTML 字节封装。 |

包测试使用外部进程/模型夹具覆盖真实 Loader 与 Session 工具管道。原生 Windows 冒烟测试只读，纳入 [Windows CI](../../../.github/workflows/ci-windows.yml) 的阻塞性原生测试任务，在其他系统上自行跳过。同一阻塞任务也选入 PowerShell 协议测试，使用 mock Office/CIM 对象执行实际脚本。在 Windows 上，这些测试强制要求内置 Windows PowerShell 5.1，并在 PowerShell 7 可用时一并验证。真实 Office 连接、剪贴板持久性、权限差异和用户弹窗仍需要 Windows 验收；这些测试不能证明路线图中的延迟目标。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [工具](../../core/tools/README.zh.md)——执行、规范结果和展示。
- [用户审批](../../interaction/user-approval/README.zh.md)——记录审批决策。
- [子进程](../../subprocess/subprocess/README.zh.md)——受管理进程生命周期。
- [Microsoft Office 自动化](https://learn.microsoft.com/en-us/previous-versions/office/troubleshoot/office-developer/use-visual-c-automate-run-program-instance)——运行实例选择和 ROT 注册。
- [HTML 剪贴板格式](https://learn.microsoft.com/en-us/windows/win32/dataxchg/html-clipboard-format)——UTF-8 偏移和片段封装。

<a id="model-experience"></a>
## 模型体验

### 已安装的桌面工具

#### 模型看到的内容

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-windows-desktop)描述了可用操作。Office Schema 只在应用已注册时出现；写入 Schema 还要求 `enableMutations`。插件不添加系统提示词片段。

#### Token 影响

注册的 Schema 只在插件挂载于 Agent 作用域期间贡献上下文。结果包含有界 JSON 记录、单元格矩阵、标题或操作回执；不获取桌面截图。

#### KV Cache 影响

插件加载后 Schema 保持稳定。以不同 Office 能力或写入设置重新加载会改变工具 Schema 前缀，可能使该位置起的缓存复用失效。

### 桌面操作结果

#### 模型看到的内容

成功结果呈现规范 JSON 对象。失败通过工具注册器保留类型化错误码，包括应用不可用、文档 id 失效、审批拒绝、输出限制和写入结果未知。结果数据进入现有 tool/result Session 记录。

#### Token 影响

每次完成调用都会追加结果，受配置的数据获取限制和现有工具输出保留策略约束。审批请求和决策使用现有审批服务的记录行为。

#### KV Cache 影响

工具结果追加到历史，不改写先前消息。模型提供方负责缓存可用性和淘汰。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **交互式 Windows 会话**——工作进程需要常规桌面访问；服务会话、不同用户或完整性级别，以及严格的 COM 策略可能阻止连接。
- **Office 实例选择**——ROT 连接访问一个已注册实例，不包含全部 Excel 或 Word 实例。新版 Outlook 和 Office Web 应用不属于经典 COM 路径。
- **写入恢复**——连接器没有文件系统快照或 Office 事务。杀掉工作进程无法撤销已完成的 COM 调用、Excel 事件、Outlook 草稿或剪贴板替换。
- **发现与原生桌面控制**——MCP 文件系统发现、ReFS 快照、UIA、OCR、后台捕获、通知和终端改动属于独立能力。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
