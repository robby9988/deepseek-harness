# 启用 Windows 桌面自动化

[English](windows-automation.md) | 中文

本指南组合可选的 Windows 桌面、PowerShell 发现、文件恢复与终端适配器。只有选择覆盖配置后才会改变标准 profile。请使用包含对应已签名原生产物的 Windows 工作副本或发行包；Linux 交叉检查不会生成可运行的 Windows 安装程序。

## 从可选组合开始

在 Windows 工作副本中，为标准 Web profile 选择 [Windows 覆盖配置](../../../apps/cli/config/examples/windows-automation.cordis.yml)：

```powershell
dsh web --patch "$PWD/apps/cli/config/examples/windows-automation.cordis.yml"
```

请为会话选择 **Standard**。本示例整体替换发行包中的 Standard preset 声明，保留其其他工具并替换 PowerShell 行；Creator、PTC 和 Minimal 继续使用各自定义。补丁格式不会递归合并 `config.plugins` 列表。若已自定义 Standard，请先将修改的行合入自己的完整声明。MCP 专用覆盖配置与 Windows 自动化覆盖配置各自挂载一个终端服务，请勿叠加使用。

覆盖配置启用 Office 发现、需审批的桌面写入、有界 UI Automation 及 PowerShell 回退、只读的 `desktop:` 和 `mcp:` PowerShell provider、按所有者隔离的文件检查点及可选 NTFS 伴生元数据。它选择既有终端后端的 PowerShell 方言；本地 subprocess provider 在 Shell 启动前，把 ConPTY 中继放入原生 Job。示例要求该原生 Job owner 可用，限制总内存为 4 GiB、进程数为 64、CPU rate 为 8000/10000。请按工作区调整部署预算。

已有会话的沙箱和审批策略继续生效。如果其他可选覆盖配置已挂载终端或持久化 `pwsh`，请合并为同一组合，避免重复服务。普通管道回退只适用于尚未执行命令、且已明确确认 PTY 分配不可用的情况；保留的 `pwsh-sandbox` provider 为其提供遵守沙箱策略的 `ctx.shell`。回退使用全新 Shell 状态，不提供两个虚拟驱动器。

每个 MCP 服务器仍需设置 `toolLoading: search` 才能避免提前注入全部 schema。覆盖配置不会授权或重新配置现有服务器。请按 [MCP PowerShell 指南](mcp-pwsh.zh.md)进行发现、显式 schema 读取和后续步骤调用。`trustedReadOnlyTools` 默认为空；只有管理员审核过的精确“服务器／工具原名”条目才能免除桥接器额外的一次性审批。正常策略、guard 与审计始终保留。

## 先读取桌面结构，再捕获画面

使用 `windows_desktop_query` 获取 HWND 和进程，再用 `windows_uia_snapshot` 取得有界控件树。启用 `desktopDrive: true` 后，成功结果会在调用方 agent（智能体）的下一条持久化 PowerShell 命令中同步：

```powershell
Get-ChildItem desktop:\windows
$tree = Get-Content desktop:\windows\42\tree.json -Raw | ConvertFrom-Json
$tree.nodes | Where-Object { $_.name -like '*Save*' } | Select-Object id, name, patterns, bounds
```

请使用目录返回的十进制 HWND；`42` 仅为示例。这是最近一次成功观测的只读缓存，不是实时操作系统挂载。使用 `windows_uia_snapshot` 刷新。新观测、任意 UIA 操作、过期、工作进程重启或所有者销毁，都会使对应身份失效。PowerShell 缓存同样会过期，传输不会延长寿命。Invoke 与 SetValue 继续使用正常审批工具及 snapshot／element ID，不接受 Shell 提供的选择器作为操作权限。

Office 工具连接已有 Excel、Word 对象，只暴露已安装应用的能力。可检查未保存文档、读取有界区域、提取 Word 大纲及创建 Outlook 草稿。剪贴板写入支持 Unicode 文本、CF_HTML 和文件列表。实现不会发送 Outlook 邮件；Office AutoSave、同步及加载项仍可能持久化已批准的修改。文件检查点不能撤销 Office、剪贴板或其他应用状态。

## 启用原生视觉与通知扩展

安装匹配的原生 addon，并配置附件存储及支持图像输入的模型路由后，可设置 `windows-desktop.capture.enabled: true`。`windows_capture_window` 捕获显式指定的窗口或裁剪区域，不要求将窗口置顶。支持遮挡窗口，不代表最小化窗口、受保护内容、无权访问的进程或不支持的驱动一定能返回有效画面。

仅在应用具有 Windows 包身份并安装识别语言后设置 `windows-desktop.ocr.enabled: true`。`windows_ocr_window` 使用本地 `Windows.Media.Ocr`，返回文字与单词矩形，不上传捕获图像。这条路径兼容 CPU，不宣称仅限 NPU 的 Windows AI OCR API 可在所有机器工作。缺少身份或语言会明确报告能力不可用；可关闭该选项，保留 UIA 或启用既有画面捕获工具。失败的桌面动作不会自动换后端重放。同时启用 UIA 与 OCR 后，可选的 `ocr.fallbackForEmptyTree: true` 会在 UIA 成功返回空树时补充本地 OCR；失败的桌面动作不会通过 OCR 重放。

[可选 Windows 身份打包指南](../../../apps/desktop/windows-identity/README.zh.md)提供稀疏包构建器和显式通知授权应用。普通安装不会自动开启系统功能或授予通知访问。安装该包并授权后，可设置 `notifications.enabled: true`。没有权限时监听器保持停用。

通知发出类型化的 `windows-desktop/notification` 事件。需要唤醒 agent 时，同时设置 `notifications.forwardToSession` 为已存活的 Session ID，并在 `notifications.appIds` 配置允许的精确 AppUserModelID。`maxForwardsPerMinute` 限制自动输入频率。转发文字标记为不可信内容，进入正常 follow-up 流程，工具审批仍生效。连接器不会自动发消息或创建任意新会话。关闭转发后，可仅由部署自有工作流消费事件。

## 恢复文件编辑

同时在 `fs-sandbox` 和 `tool-fs` 启用检查点后，`write`、`edit` 和 `apply_patch` 会在存活的 Agent 所有者下捕获原始字节或原始不存在状态。`file_history` 列出并恢复该所有者仍保留的检查点。符合条件的 ReFS 文件使用块克隆；不支持的卷或区域使用有界复制备份。回退捕获超限会在受保护的修改前拒绝操作。

恢复会检查当前文件身份／版本和写入权限，再逐个还原文件。外部并发编辑可能产生冲突，请检查报告后再决定是否重试。这不提供多文件原子事务、崩溃后持久快照、全卷备份或任意 Shell／COM 写入保护。要求检查点时，其他直接使用文件系统的调用方必须采用 capture API。会话／插件销毁及保留上限会移除临时历史。

可选的 `file_metadata` 在固定 NTFS 流命名空间保存有界摘要／索引 ID。读取时根据主数据流摘要区分不存在、有效与过期状态。元数据仍是不可信、可丢弃的缓存，不属于检查点历史。复制、替换或非 NTFS 目标可能丢弃它。

## 选择高级集成

| 能力 | 显式配置 | 边界 |
|---|---|---|
| 索引文件名 | `tool-fs-search.everythingExecutable` 指向已安装 `es.exe` 的绝对路径 | 可选 Everything IPC；不支持的查询、失败和空候选回退 ripgrep；`glob` 的 `fresh: true` 始终实时遍历 |
| 提权命令 | 持久化 PowerShell 的 `enableSudo: true` | 要求 Windows 原生 inline 模式、显式 full-access 会话策略和一次性审批；UAC 仍生效，提权 Shell 从全新状态开始 |
| 投影资源 | [fs-projfs](../../../packages/fs/fs-projfs/README.zh.md)，设置 `enabled: true`、全新 `mountRoot` 与有界不可变资源 | 必须预先启用 Windows 可选 ProjFS 功能；实现真实枚举与数据填充，不自动挂载全部 MCP 资源 |
| Windows Agent Connectors | [mcp-windows-registry](../../../packages/mcp/mcp-windows-registry/README.zh.md)，选定名称并精确固定命令／参数 | ODR 预览 JSON stdio 接口；不自动注册服务器、安装、展开凭证或授予信任 |

Everything 即使返回的单个文件仍存在，索引也可能过期；要求完整性时请实时遍历。内容搜索继续使用 ripgrep。ProjFS 操作前回调拒绝修改投影资源，但系统没有 pre-create 或 ADS 通知；本地额外文件和卸载后的缓存字节不构成只读安全边界。原始配置资源保持不可变。

## 在目标 Windows 机器验收

构建匹配二进制后运行对应的 Windows 原生测试。测试保留平台检查；Linux 的跳过不等于通过。各包 README 列出准确的验证命令。[MCP 发现基准](../../../benchmarks/mcp-tool-discovery/README.zh.md)覆盖 50 个工具，分别测量初始序列化上下文字节与 token 估值，不等同于供应商实际计费 token。

| 验收场景 | 需要观察的结果 |
|---|---|
| 未保存 Excel 报表 → 结构化读取 → 审批后写入剪贴板 | 使用已有文档，有界值与 CF_HTML 保留内容，无主动发送／保存 |
| 多文件编辑 → 故意破坏 → `file_history` 恢复 | 支持的捕获先于写入，冲突明确报告，每个成功项的恢复内容匹配原始内容 |
| 通知 → 允许的存活 Session → 草稿 | 撤销权限停止监听，只有允许应用被转发，对外动作仍等待审批 |
| ConPTY 与进程故障 | 进度输出正常，取消后所属进程范围为空，分配／清理失败明确可见 |
| ReFS 与普通 NTFS | 实际卷上的克隆条件和回退上限成立；采集耗时，不预设已达标 |

路线图中的供应商 token 降低 75%、截图减少 80%、桌面动作 500 ms、管道 P95 15 ms、目录恢复捕获 50 ms，均需实测 Windows 工作负载。已实现机制与便携测试不能证明这些性能结果。ReFS 块克隆按文件与区域执行，不承诺零分配或原子目录回滚。
