---
description: "配置 Windows 控件检查、窗口捕获、已打开 Office 文档、剪贴板数据和受限系统查询。了解审批、图像限制与工作进程恢复。"
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

[English](README.md) | 中文

## 概述

读取已打开的 Excel 工作簿（包括未保存的修改），并提取已打开 Word 文档的标题。查询 Windows 进程、前景窗口、硬件和网络配置。可选 UI Automation 功能读取有界控件树，并执行已获审批的 Invoke 或 SetValue 动作；可选窗口捕获返回图像，不主动置顶目标窗口。可选 Office 和剪贴板写入同样分别要求审批。桌面访问超出工作区文件范围；中断会丢弃保留的引用，写入结果不确定时必须先检查再重试。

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

Office、剪贴板和系统查询工作进程默认使用内置的 `powershell.exe`；`executable` 可选择 Windows 上的 Windows PowerShell 5.1 或 PowerShell 7。桌面操作需要用户的交互会话以及访问目标应用的权限。工作进程以子进程实现提供的桌面权限运行，位于受限令牌 PowerShell 沙箱之外。启用本插件会授予超出工作区文件系统范围的桌面读取权限。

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
| `maxResultBytes` / `maxRequestBytes` | `262144` | 限制完整 UTF-8 响应/请求帧的字节数；捕获响应使用由 PNG 大小计算的独立限额。 |

审批发生在每个写入工具的执行函数内。审批服务或通道缺失、拒绝或取消都会阻止分发。卸载插件会取消待处理的审批请求，阻止对应写入分发，即使审批答复稍后才到达也一样。卸载或替换审批服务也会取消使用该服务的写入，包括已获批准但仍排在读取后等待的请求；桌面读取工具保持可用。旧服务的迟到答复不能授权新操作。现有审批服务将请求和决策记录到 Session。UIA 动作、Excel 编辑、Outlook 草稿和剪贴板写入分别请求审批；它们均不接受模型提供的 `approved` 参数。

### UI Automation 控件树

设置 `uia.enabled: true` 后显示 `windows_uia_snapshot`。默认的 `uia.backend: auto` 在子进程实现支持宿主本地 Node 工作进程时探测原生扩展。扩展不可用时，插件先确认探测进程已退出，再选择独立的 PowerShell UIA 工作进程。没有宿主本地 Node 支持时，`auto` 直接选择 PowerShell。UIA 默认保持禁用。另设 `enableMutations: true` 可显示 `windows_uia_invoke` 和 `windows_uia_set_value`；每次动作仍要求宿主审批。

选择 `uia.backend: native` 可要求使用预编译的 Windows x64 或 arm64 扩展和宿主本地 Node 工作进程。选择 `powershell` 可通过托管 .NET UI Automation 执行，无需原生扩展。配置的 `executable` 必须提供 `UIAutomationClient`、`UIAutomationTypes` 和 `WindowsBase`；默认使用内置 Windows PowerShell 5.1。缺少这些程序集的 PowerShell 7 安装会在能力探测时明确失败。

仅在插件启动时选择后端。协议错误、超时、取消或无法确认探测进程清理完成都会阻止启动，不会转选其他后端。选定的后端在插件重新加载前保持不变，工作进程重启后也一样。已分发的动作绝不会换一个后端重放。

| UIA 设置 | 默认值 | 作用 |
|---|---|---|
| `uia.enabled` | `false` | 启用控件读取和能力探测。 |
| `uia.backend` | `auto` | 在启动时选择 `auto`、`native` 或 `powershell`。 |
| `uia.maxNodes` | `256` | 限制返回的控件数量。 |
| `uia.maxScanNodes` | `2048` | 限制访问的控件数量；不得小于 `uia.maxNodes`。 |
| `uia.maxDepth` | `12` | 限制所选窗口下的子节点深度。 |
| `uia.connectionTimeoutMs` | `500` | 在 Windows 遵守该设置时限制原生提供方连接等待。 |
| `uia.transactionTimeoutMs` | `2000` | 在 Windows 遵守该设置时限制原生提供方事务等待。 |
| `uia.snapshotTtlMs` | `30000` | 限制唯一保留快照的存活时间。 |

调用 `windows_uia_snapshot` 时可传入十进制或十六进制 `windowHandle`；省略时选择前景窗口。结果包含数字控件类型、名称、automation id、位置尺寸、状态标记及支持的 `invoke`/`value` 模式。将控件树视为完整结果前，先检查 `truncated` 和 `reasons`。文本与完整响应字节数还受共享限制约束。UIA 不读取密码值，也不获取截图。

将返回的 `snapshotId` 和 `elementId` 原样传给动作。它们属于调用 Agent 的 UIA 工作进程。新快照、到期或工作进程重启都会使其失效；等待审批不会延长存活时间。每次尝试 UIA 动作都会消耗其快照，包括失败的动作。下一次动作前必须重新读取快照。SetValue 接受空文本以清空可写控件。禁用控件、不支持的模式和只读值会明确失败，不会回退到鼠标或键盘输入。UIA 不会锁定应用来阻止用户同时编辑；Invoke 动作可能提交、删除、打开对话框或以其他方式改变应用状态。

### 窗口图像

设置 `capture.enabled: true` 后显示 `windows_capture_window`。此功能要求 Windows 10 1903 或更新版本、匹配的原生产物、宿主本地 Node 工作进程、附件存储和模型服务。每次调用均在读取窗口前检查当前模型是否接受图像。捕获独立于 `uia.enabled`，不要求写入审批。

显式传入桌面查询或 UIA 快照返回的 `windowHandle` 字符串及其 `processId`。可选 `region` 包含 `left`、`top`、`width`、`height`，单位为相对于所捕获窗口的物理像素，不是屏幕坐标。省略区域时捕获完整窗口。目标失败时，连接器不会替换为前景窗口、其他窗口或整个显示器；不会恢复最小化窗口或将其置顶，并保留 Windows 捕获边框。

`capture.maxFramePixels` 和 `capture.maxDimension` 在分配帧池前约束完整源窗口，即使只请求小区域也会检查。`capture.maxImagePixels` 和 `capture.maxImageBytes` 约束返回区域及编码后的 PNG；更低的附件限制优先。`capture.timeoutMs` 限制首帧等待，共享 `timeoutMs` 仍限制完整工作进程请求。捕获工作进程计入 base64 膨胀与完整响应元数据，不提高 Office 或 UIA 的响应限制。

结果在存储的图像引用旁记录源尺寸和裁切区域。附件规范化可能调整图像大小或重新编码；其 `width`、`height`、`originalDimensions` 描述存储的图像。将显示图像中的点映射回所捕获窗口时，各轴先乘以区域尺寸与存储图像尺寸的比值，再加区域的 `left` 或 `top`。图像块进入 Session 前已完成持久化；PNG base64 不作为模型可见文本输出。

取消调用或卸载附件、模型服务会阻止迟到的图像结果。如果取消发生在附件存储期间，工具会等待该存储操作结束后再拒绝调用；已经存储的内容寻址图像可能保留。

### 本地 OCR 与空控件树

设置 `ocr.enabled: true` 以提供 `windows_ocr_window`。Windows.Media.Ocr 后端使用可在 CPU 上运行的本地识别，要求包标识、已安装的识别语言、WGC 扩展和宿主本地 Node 工作进程。无需支持图像的云端模型。`ocr.language` 选择已安装的 BCP-47 语言；空值选择用户配置语言。`ocr.maxWords` 默认为 2048。识别使用捕获尺寸/像素预算，以及共享文本、响应字节数和进程截止时间；PNG 不会离开辅助进程。

`ocr.fallbackForEmptyTree: true` 还要求 `uia.enabled`。成功的 UIA 快照不包含有名称的非根控件时，快照工具只从该快照的精确 HWND 和进程读取 OCR，并作为同一已记录结果的 `ocr` 字段返回。合并结果仍受 `maxResultBytes` 限制。它不会重试失败的 UIA 读取/动作、猜测其他目标或静默调用云端模型。其他不完整树可使用显式 OCR 工具及有界区域。词矩形相对于所选区域；加上区域原点即可得到窗口相对坐标。

[原生读取参考](../../../native/system/docs/desktop-reads/README.zh.md)负责定义识别要求。标准 NSIS 构建不具有包标识；可选的[身份打包流程](../../../apps/desktop/windows-identity/README.zh.md)提供匹配的可执行文件清单和已签名稀疏包。Windows AI TextRecognizer 是另一套依赖 NPU 的 API；本插件不声称该 API 内部存在 CPU 降级路径。

### 只读桌面目录

配合 `uia.enabled` 和持久 PowerShell 工具设置 `desktopDrive: true`，可将最后一次接受的 UIA 结果映射至 `desktop:\windows\<decimal HWND>\tree.json`。这是 Agent 拥有的只读缓存，内容均已记录。Windows PowerShell 5.1 支持列出 `desktop:\` 并读取快照路径。目录导航不会额外读取设备，也不持有凭证。使用 `windows_uia_snapshot` 刷新；后续快照或动作尝试、失败、过期或拥有者释放均会使缓存失效。Invoke 和 SetValue 仍需通过现有的审批工具。

### 新通知事件

设置 `notifications.enabled: true`，仅在 Windows 已授予打包应用通知访问权限时监听。Denied、Unspecified 或 Unavailable 会停用订阅，不弹出提示。独立的前台权限应用负责授权。原生监听器接收新添加的通知，限制排队 ID 和文本，并在每次等待前后检查操作系统权限。权限撤销、队列溢出、畸形输出或工作进程错误会停止监听器并发出停止事件；插件卸载会取消待处理读取并确认工作进程退出。恢复需要重启或重新加载，不会重放停用期间错过的通知。

生产者发出带类型的 `windows-desktop/notification` 事件。若要唤醒已有 Session，还需把 `notifications.forwardToSession` 设置为其精确的活动 id，并明确提供 `notifications.appIds` AUMID 白名单。转发配置为空时仅发出事件。`notifications.maxForwardsPerMinute` 默认为 10；超预算通知和不可用目标 Session 会报告，但不入队。原生 `maxQueued` 默认为 256，`waitMs` 默认为 5000，且必须小于共享请求截止时间。

允许的通知通过普通 agent 收件箱进入，携带 `windows-notification` 来源、精确操作系统 id、应用 id、时间戳以及有界的不可信通知文本。来源在模型输入前经过 Session 持久化保留。它可以唤醒配置的 workflow/goal Session 来准备草稿，但不能授予审批、发送邮件或 IM，也不能清空通知中心。用户可在 Windows 设置中撤销访问权限。

### 已连接文档与剪贴板内容

读取或写入前先列出 Excel 或 Word 文档。返回的每个 id 属于该 Agent 及其工作进程。同一应用再次列举会替换原有 id；工作进程重启或文档关闭后需要重新列举。连接器使用 ROT 注册的实例，它可能与前景实例不同。注册探测成功并不代表应用正在运行；实例不可用时会返回可操作的错误说明。

Excel 读取返回原始 `Value2` 值，包括日期的序列数值。写入要求尺寸精确匹配的矩形矩阵，只接受字面 JSON 标量值；在赋值前拒绝类似公式的字符串、只读工作簿和含合并单元格的区域。写入不调用 `Save`，`saved:false` 描述的是该操作，不保证阻止 Office AutoSave 或用户自行保存。Excel 事件和重新计算可能运行。Word 大纲最多扫描 `maxItems` 个段落，并通过 `truncated` 明示结果不完整；文本截断不会拆开 UTF-16 代理对。

Outlook 在保存草稿前明确选择纯文本格式，不发送邮件；默认草稿文件夹可能与用户邮件服务同步。HTML 剪贴板写入要求纯文本备用内容，并使用 UTF-8 字节偏移。文件剪贴板写入携带现存本地文件的绝对路径，不是文件句柄或内容。生成文件列表前，连接器会检查驱动器和每个路径分段，拒绝映射的网络驱动器和重解析点，包括符号链接和 junction。检查只反映准备时的路径；接收应用稍后使用剪贴板时会重新解析这些路径。剪贴板适配器不会粘贴、按键或投递消息；工作进程退出后剪贴板内容仍可用。

### 失败与恢复

已分发请求发生超时、取消、响应格式错误或传输失败时，会停止受影响的工作进程，并等待其受管理进程范围退出。非法 UTF-8 会作为协议错误处理，不会被替换成文本后作为成功结果返回。取消排队中的请求会阻止分发，不会中断正在执行的读取。工作进程终止后的下一次请求启动新进程。可能已分发的写入报告 `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`；重试前必须检查目标。写入不会自动重试或回滚。无法确认工作进程退出时，禁止该工作进程的后续请求，并报告 `WINDOWS_DESKTOP_CLEANUP_FAILED`。

Office 适配器不会关闭已连接的应用，也不会修改全局 `DisplayAlerts` 设置。原生 UIA 提供方等待限制补充了受管理工作进程的截止时间，但不保证完整操作的延迟。托管 PowerShell UIA 没有等价的单个提供方连接或事务超时设置，也不会配置原生自动聚焦开关。其阻塞调用仍由外层 `timeoutMs` 截止时间和工作进程终止约束；目标应用可能改变焦点。[本地子进程实现](../../subprocess/subprocess-local/README.zh.md)负责 Job Object 支持、环境变量清理、终止以及其文档明确的隔离降级；本插件不会提升这些保证。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

宿主验证工具参数、取得审批，再向 Agent 专属的工作进程发送 JSON 行。Office、剪贴板和 CIM 请求使用 PowerShell STA 工作进程。简短的编码引导程序从 stdin 读取固定脚本，避免 Windows 命令行长度限制。COM 与前景窗口访问使用小型进程内 .NET 互操作定义；此路径不需要额外的 C++/Rust 构建工具、内核驱动或原生包。

UIA 请求使用受管理 Node 辅助进程与延迟加载的[原生 UIA 入口](../../../native/system/docs/uia.md)，或使用以 `-MTA` 启动的独立 PowerShell 进程。原生会话拥有其 MTA 线程；PowerShell 会话通过托管 UI Automation 执行，并在自身进程内保留实时控件引用。在 Electron 下显式选择 Node 执行模式，使同步 UIA 调用始终位于桌面宿主进程之外。两个 UIA 后端遵循相同的串行请求、字节限制、审批与取消规则，均不与 Office 工作进程共享保留的标识。

捕获使用第三个 Agent 专属 Node 工作进程和独立的[原生捕获入口](../../../native/system/docs/capture.md)。每次原生请求拥有自己的 WGC 帧池、D3D 资源和 MTA 线程；UIA 引用不会进入捕获过程。附件服务负责持久化图像的校验、规范化和存储。

JSON 解码保留字符串，包括看起来像时间戳的文本。有相应参数时使用 `ConvertFrom-Json -DateKind String`，否则使用互操作类型中的框架 JSON 读取器。兼容路径在工作进程启动时初始化该类型；较新的 PowerShell 版本推迟到桌面操作需要时再初始化。

工作进程在调用之间保留精确的文档 COM 引用，并在每次操作后释放临时引用。现有持久 PowerShell 工具保持独立：其交互式 PTY 和用户命令不承载桌面协议或文档状态。插件和 Agent 销毁时会等待工作进程终止，再释放拥有的资源。

| 源码 | 职责 |
|---|---|
| [tools.ts](src/tools.ts) | 工具 Schema、参数限制和强制写入审批。 |
| [worker-client.ts](src/worker-client.ts) | 串行请求、字节限制、截止时间与进程恢复。 |
| [script.ts](src/script.ts) | 白名单内的 Office、剪贴板和 CIM 操作。 |
| [uia-script.ts](src/uia-script.ts) | Node 辅助进程、原生 UIA 分发与错误转换。 |
| [uia-powershell-script.ts](src/uia-powershell-script.ts) | 托管 UIA 读取、控件引用保留和有界 JSON 协议。 |
| [capture-tools.ts](src/capture-tools.ts) | 图像路由准入、窗口参数、持久化图像结果与呈现。 |
| [capture-script.ts](src/capture-script.ts) | 原生捕获分发、收紧图像限制与有界 base64 传输。 |
| [clipboard.ts](src/clipboard.ts) | CF_HTML 字节封装。 |

包测试使用外部进程/模型夹具覆盖真实 Loader 与 Session 工具管道，包括分别审批的 UIA 动作和刷新的控件标识。Office/系统只读冒烟测试纳入 [Windows CI](../../../.github/workflows/ci-windows.yml) 的阻塞性原生测试任务，在其他系统上自行跳过。同一任务选入 PowerShell 协议测试，使用 mock Office/CIM 对象执行实际脚本，要求 Windows PowerShell 5.1，并在 PowerShell 7 可用时一并验证。[原生 UIA 验证](../../../native/system/docs/uia.md#verification)负责真实 Windows 控件执行。真实 Office 连接、剪贴板持久性、权限差异和用户弹窗仍需要 Windows 验收；这些测试不能证明路线图中的延迟目标。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [工具](../../core/tools/README.zh.md)——执行、规范结果和展示。
- [用户审批](../../interaction/user-approval/README.zh.md)——记录审批决策。
- [子进程](../../subprocess/subprocess/README.zh.md)——受管理进程生命周期。
- [原生 UIA](../../../native/system/docs/uia.md)——控件所有权、平台支持和 Windows 验证。
- [原生窗口捕获](../../../native/system/docs/capture.md)——图像获取、像素限制和 Windows 验证。
- [Microsoft Office 自动化](https://learn.microsoft.com/en-us/previous-versions/office/troubleshoot/office-developer/use-visual-c-automate-run-program-instance)——运行实例选择和 ROT 注册。
- [HTML 剪贴板格式](https://learn.microsoft.com/en-us/windows/win32/dataxchg/html-clipboard-format)——UTF-8 偏移和片段封装。

<a id="model-experience"></a>
## 模型体验

### 已安装的桌面工具

#### 模型看到的内容

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-windows-desktop)描述了可用操作。Office Schema 只在应用已注册时出现；UIA Schema 要求 `uia.enabled`，捕获要求 `capture.enabled`，OCR 要求 `ocr.enabled`，写入 Schema 还要求 `enableMutations`。插件不添加系统提示词片段。

#### Token 影响

注册的 Schema 只在插件挂载于 Agent 作用域期间贡献上下文。结构化桌面操作返回有界 JSON。显式捕获追加一个图像块及源尺寸、区域元数据；视觉 Token 用量取决于存储的图像和模型路由。裁切可减小返回图像，但不会缩小完整窗口捕获的分配量。

#### KV Cache 影响

插件加载后 Schema 保持稳定。以不同 Office 能力、UIA 或捕获启用状态、写入设置重新加载会改变工具 Schema 前缀，可能使该位置起的缓存复用失效。

### 桌面操作结果

#### 模型看到的内容

成功结果呈现规范 JSON 对象；捕获还呈现持久化图像附件。失败通过工具注册器保留类型化错误码，包括应用或捕获目标不可用、文档或控件 id 失效、不支持的 UIA 动作、审批拒绝、输出限制和写入结果未知。结果数据进入现有 tool/result Session 记录。

#### Token 影响

每次完成调用都会追加结果，受配置的数据获取限制和现有工具输出保留策略约束。审批请求和决策使用现有审批服务的记录行为。

#### KV Cache 影响

工具结果追加到历史，不改写先前消息。模型提供方负责缓存可用性和淘汰。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **交互式 Windows 会话**——工作进程需要常规桌面访问；服务会话、不同用户或完整性级别，以及严格的 COM 策略可能阻止连接。
- **Office 实例选择**——ROT 连接访问一个已注册实例，不包含全部 Excel 或 Word 实例。新版 Outlook 和 Office Web 应用不属于经典 COM 路径。
- **UIA 可用性**——自绘应用和不完整的无障碍提供方可能只暴露少量有用控件，或阻塞请求。PowerShell 可替代不可用的原生后端，但两者均依赖应用的无障碍提供方；可选 OCR 降级仅覆盖已成功识别目标的空树，其他提供方错误仍会明确报告。
- **捕获可用性**——捕获要求交互式图形会话。隐藏、最小化、已替换或已调整尺寸的目标可能被拒绝；受保护内容可能被排除或显示为空白。SDR 路径不提供 HDR 色调映射，也不回退到屏幕 DC、PrintWindow、OCR 或云端。
- **写入恢复**——连接器没有文件系统快照或应用事务。杀掉工作进程无法撤销已完成的 UIA 动作、COM 调用、Excel 事件、Outlook 草稿或剪贴板替换。
- **其他 Windows 能力**——MCP 文件系统发现、ReFS 快照和终端改动属于独立能力。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
