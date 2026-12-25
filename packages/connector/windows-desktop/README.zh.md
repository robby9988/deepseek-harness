---
description: "配置 Windows 上已运行的 Office 文档、剪贴板写入、有界 CIM 系统查询以及按权限启用的通知监听。GUI 控制已迁移至 device-control 包组。"
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

[English](README.md) | 中文

## 概述

读取已打开的 Excel 工作簿（含未保存编辑）并提取已打开 Word 文档的大纲标题。查询 Windows 进程、前景窗口、硬件与网络配置。可选的 Office 与剪贴板写入均要求逐次宿主审批；可选通知监听仅在已具备 Windows 包标识与用户授权时启用。桌面 GUI 自动化（UIA、窗口捕获、OCR、受控输入与 `desktop:`）已迁移至 [`@deepseek-ai/dsh-device-control`](../../device-control/device-control/README.zh.md)、[`@deepseek-ai/dsh-device-win32`](../../device-control/device-win32/README.zh.md) 和 [`@deepseek-ai/dsh-tool-device-control`](../../device-control/tool-device-control/README.zh.md)。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将此可选插件与现有工具和本地 Windows 子进程提供方一起挂载。插件在 POSIX 执行环境中不注册任何工具。它在加载时探测 Office 注册情况并省略未安装应用的工具；安装 Office 后请重新加载。基于文件的 Office 处理仍可通过 [Office kit](../../document/office-kit/README.zh.md) 使用。

```yaml
- id: windows-desktop
  name: '@deepseek-ai/dsh-windows-desktop'
  config:
    enableMutations: false
```

Office、剪贴板和系统查询工作进程默认使用内置 `powershell.exe`；`executable` 可在 Windows 上选择 Windows PowerShell 5.1 或 PowerShell 7。桌面操作需要用户的交互式会话以及目标应用访问权限。工作进程以子进程提供方的桌面权限运行，不处于受限令牌 PowerShell 沙箱内。启用此插件会授予超出工作区文件系统的桌面读取权限。

### 设置与审批

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-windows-desktop)列出了全部可接受设置。这些限制作用于数据获取和完整 JSON 消息，独立于后续模型输出保留策略。

| 设置 | 默认值 | 效果 |
|---|---|---|
| `enableMutations` | `false` | 暴露写入工具；每次写入仍会请求宿主审批。 |
| `timeoutMs` | `15000` | 限制单次请求（含工作进程启动）的截止时间。 |
| `shutdownTimeoutMs` | `5000` | 限制确认托管工作进程退出的时间。 |
| `maxItems` | `200` | 限制列表项数量和扫描的 Word 段落数。 |
| `maxCells` | `10000` | 限制 Excel 区域的单元格数。 |
| `maxTextChars` | `32768` | 限制输入字段与单个单元格文本长度。 |
| `maxResultBytes` / `maxRequestBytes` | `262144` | 限制完整 UTF-8 响应/请求帧字节数。 |

审批在每个写入执行器内部进行。缺少审批服务或通道、拒绝或取消都会阻止派发。卸载插件会取消待处理审批请求并阻止写入派发，即使审批结果稍后到达。卸载或替换审批服务也会取消使用该服务的写入（包括仍在读取队列后等待的已批准请求）；桌面读取工具保持可用。Excel 编辑、Outlook 草稿与剪贴板写入分别要求审批；均不接受模型提供的 `approved` 参数。

### 新通知事件

设置 `notifications.enabled: true` 仅在 Windows 已授予打包应用通知权限时开始监听。权限被拒绝、未指定或不可用时静默禁用订阅且不弹窗提示。同意授权由独立的前台权限应用负责。原生监听器接收新增通知，限制排队 ID 与文本，并在每次等待前后复核 OS 权限。权限撤销、队列溢出、输出畸形或工作进程故障会停止监听并触发停止事件；卸载插件会取消等待并确认工作进程退出。恢复监听需重启/重新加载，期间错过的通知不会重放。

生产者发出类型化的 `windows-desktop/notification` 事件。若需唤醒现有 Session，请同时将 `notifications.forwardToSession` 设为精确的存活 ID 并提供显式 `notifications.appIds` AUMID 列表。留空仅发出事件。`notifications.maxForwardsPerMinute` 默认为 10；超预算通知与不可用目标 Session 会记录警告而不入队。原生 `maxQueued` 默认为 256，`waitMs` 默认为 5000（低于共享请求截止时间）。

允许的通知通过 `windows-notification` 来源、精确 OS ID、应用 ID、时间戳和有界不可信文本进入普通 Agent 收件箱。该来源在到达模型输入前经 Session 持久化。它可唤醒已配置的工作流/目标 Session 准备草稿；无法授予审批、发送邮件或 IM 或清空操作中心。用户可在 Windows 设置中撤销权限。

### 已连接文档与剪贴板内容

读写 Excel 或 Word 文档前须先列出文档。返回的每个 ID 归属于对应 Agent 与工作进程。重新列出同一应用会替换其 ID；工作进程重启或文档关闭后须重新列出。连接器使用 ROT 中注册的实例，可能不同于前台实例。注册探测成功不代表应用正在运行；实例不可用会返回明确错误。

Excel 读取返回原始 `Value2` 值（含日期序列号）。写入要求精确的矩形矩阵并仅接受 JSON 标量值；类似公式的字符串、只读工作簿和含合并单元格的区域会在赋值前被拒绝。写入不调用 `Save`，`saved:false` 仅描述该操作，不保证绕过 Office 自动保存或用户手动保存。Excel 事件与重算仍可能运行。Word 大纲最多扫描 `maxItems` 个段落并通过 `truncated` 披露截断；文本截断不会拆分 UTF-16 代理对。

Outlook 保存草稿前显式设为纯文本格式且不发送邮件；默认草稿箱可能与邮件服务同步。HTML 剪贴板写入要求纯文本回退并使用 UTF-8 字节偏移。文件剪贴板写入携带已有本地绝对文件路径，而非文件句柄或内容。准备文件列表前连接器检查驱动器与每段路径；映射网络驱动器与重解析点（含符号链接和连接点）会被拒绝。剪贴板适配器不粘贴、不按键、不发送消息；工作进程退出后剪贴板内容仍保留。

### 故障与恢复

已派发请求发生超时、取消、畸形响应或传输故障时，受影响的工作进程会被终止并等待其托管进程范围退出。非法 UTF-8 视作协议失败而非替换字符。取消排队中的请求只会阻止派发而不中断正在进行的读取。终止后的下一请求会启动新工作进程。可能已派发的写入报告 `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`；重试前请先检查目标。写入不会自动重试或回滚。无法确认工作进程退出会禁用该工作进程的后续请求并报告 `WINDOWS_DESKTOP_CLEANUP_FAILED`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

宿主验证工具参数、获取审批并向 Agent 拥有的 PowerShell STA 工作进程发送 JSON 行以执行 Office、剪贴板和 CIM 请求。通知使用独立的宿主本地 Node 工作进程导入 `@deepseek-ai/node-addon-system/notifications`。简短的编码引导代码从 stdin 读取固定 PowerShell 脚本，避免超过 Windows 命令行长度限制。

JSON 解码保留字符串原样（含形似时间戳的文本）。在可用时使用 `ConvertFrom-Json -DateKind String`，否则回退到互操作类型中的框架 JSON 读取器。插件与 Agent 销毁时等待工作进程终止后再释放资源。

| 源码 | 职责 |
|---|---|
| [tools.ts](src/tools.ts) | 工具 Schema、参数限制与强制写入审批。 |
| [worker-client.ts](src/worker-client.ts) | 串行请求、字节限制、截止时间与进程恢复。 |
| [script.ts](src/script.ts) | 允许列表内的 Office、剪贴板与 CIM 操作。 |
| [native-read-script.ts](src/native-read-script.ts) | 用于通知读取的隔离 Node 辅助进程。 |
| [notifications.ts](src/notifications.ts) | OS 通知监听与允许列表 Session 转发。 |
| [clipboard.ts](src/clipboard.ts) | CF_HTML 字节帧构造。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [设备控制网关](../../device-control/device-control/README.zh.md) — 替代旧 UIA/捕获/OCR 工具的隐私筛选、风险分级 GUI 自动化。
- [工具](../../core/tools/README.zh.md) — 执行、规范结果与展示。
- [用户审批](../../interaction/user-approval/README.zh.md) — 记录的审批决策。
- [子进程](../../subprocess/subprocess/README.zh.md) — 托管进程生命周期。
- [Windows 桌面迁移指南](../../../docs/upgrade-guide/v0.2.3-alpha.3/windows-desktop-device-control-migration/guide.zh.md) — 从已移除的 GUI 自动化配置与工具迁移。

<a id="model-experience"></a>
## 模型体验

### 已安装的桌面工具

#### 模型看到的内容

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-windows-desktop)描述可用操作（`windows_desktop_query`、`windows_office_list`、`windows_excel_read`、`windows_excel_write`、`windows_word_outline`、`windows_outlook_draft` 和 `windows_clipboard_write`）。Office Schema 仅在应用已注册时出现，写入 Schema 还要求 `enableMutations`。插件不添加系统提示词片段。

#### Token 影响

注册的 Schema 仅在插件挂载到 Agent 作用域期间占用上下文。结构化桌面操作返回有界 JSON。

#### KV 缓存影响

已加载插件期间 Schema 保持稳定。重新加载时若 Office 能力或写入开关发生变化，工具 Schema 前缀会变化并可能使该点之后的缓存失效。

### 桌面操作结果

#### 模型看到的内容

成功结果渲染规范 JSON 对象。失败通过工具注册表保留强类型错误码，包括应用不可用、文档 ID 过期、审批被拒、输出超限与未知写入结果。结果数据进入现有的 tool/result Session 记录。

#### Token 影响

每次完成的调用会追加受采集限制与现有工具输出保留策略约束的结果。审批请求与决策沿用现有审批服务的记录行为。

#### KV 缓存影响

工具结果追加到历史末尾而不重写早期消息。缓存可用性与淘汰由模型提供方负责。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- **交互式 Windows 会话** — 工作进程需要普通桌面访问权限；服务会话、不同用户或完整性级别以及受限 COM 策略可能阻止连接。
- **Office 实例选择** — ROT 连接仅可达单个注册实例，而非所有 Excel 或 Word 实例。新版 Outlook 与 Office 网页应用不在经典 COM 路径范围内。
- **写入恢复** — 连接器不提供文件系统快照或应用事务。终止工作进程无法撤销已完成的 COM 调用、Excel 事件、Outlook 草稿或剪贴板替换。
- **GUI 自动化** — UIA、窗口捕获、OCR、受控输入、叠加层以及只读 `desktop:` 驱动器已迁移至 `@deepseek-ai/dsh-device-control`、`@deepseek-ai/dsh-device-win32` 和 `@deepseek-ai/dsh-tool-device-control`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
