# Agent Note: Win11 统一设备操控网关

Status: proposed

[English](2026-12-25-win11-device-control-gateway.md) | 中文

## Problem

当前 Windows 桌面访问以独立连接器（`@deepseek-ai/dsh-windows-desktop`）形式存在，直接注册 Windows 专属工具，缺乏统一的能力缝。这种结构带来四个缺口：手机端提供方（Android 与 iOS）缺少设备无关的注册接口与共享策略层；UI Automation 仅暴露 `Invoke` 与 `Value` 模式，返回冗长的逐节点 JSON，且对自绘控件缺乏受控输入路由器与物理急停机制；窗口截图缺少针对敏感控件的逐帧像素涂黑与多帧时序状态去重，会加速触发图像预算卸载并破坏 KV-Cache 复用（[图像卸载](../../../../packages/compaction/compaction-image-offload/README.zh.md)）；写操作审批对所有变更一刀切弹窗且只展示不透明元素标识，未区分自动放行的低危读写与人类可读的高危人工确认。

## Proposal

在新的可选包组 `packages/device-control/` 下引入三角色能力缝，并配套升级 `@deepseek-ai/node-addon-system`（`uia.node`）的 Rust 原生能力。第一期全栈实现 Windows 11 提供方与策略网关，同时在类型与接口层预留手机端提供方扩展位（`DeviceKind`、虚拟副屏元数据与触控手势动作），供后续阶段接入。

### 能力缝与包拓扑

`@deepseek-ai/dsh-device-control` 负责 `ctx.deviceControl`、品牌化不透明标识（`DeviceId`、`TargetId`、`SnapshotId`、`SegmentId`、`ActionId`）、供后续双工调度复用的单调可撤销世代号 `steeringEpoch` 与只读 `observeShadow` 钩子、`DeviceProvider` 接口、带外隐私与风险网关、跨模态反馈规划器、语义 XML 渲染器以及持久化 `SessionEventMap` 审计事件。`@deepseek-ai/dsh-device-win32` 通过按 Agent 隔离的可强杀 Node Worker 注册 Windows 11 提供方，并在第一期直接替换 [windows-desktop](../../../../packages/connector/windows-desktop/README.zh.md) 既有的 UIA、抓屏、本地 OCR 与 `desktop:` 桌面控制路径，使 `windows-desktop` 收敛为纯 Office COM、剪贴板、CIM 查询与系统通知插件并配套提供升级指南。`@deepseek-ai/dsh-tool-device-control` 注册四个稳定紧凑工具（`device_list`、`device_inspect`、`device_capture`、`device_act`）以维持工具声明前缀缓存稳定；`@deepseek-ai/dsh-client-ui-device-control` 通过 [ui-approval](../../../../packages/client/ui-approval/README.zh.md) 既有的 `conversation.approval.detail` 插槽渲染四要素人类可读审批详情与脱敏目标预览图。消费者只能调用 `ctx.deviceControl`，不得绕过网关直接调用提供方（[能力缝](../../../../docs/capability-seams.zh.md)）。

### 带外隐私与分级审批网关

所有隐私与审批校验均由宿主机代码确定性执行，绝不接受模型传入的批准标志。在任何树检视或抓屏前，可配置的拒绝表先按进程与窗口标识拦截密码管理器、系统凭据/UAC 界面及配置的银行或验证器应用并返回 `DEVICE_PRIVACY_BLOCKED`。对于含 `password: true` 或敏感控件的普通窗口，原生抓屏管线在分块帧差、PNG 编码或本地 OCR 之前直接于每帧原始 BGRA 缓冲上覆盖不透明色块，并在取帧前后双重校验 `GetWindowRect` 与顶层遮挡；发生几何位移时丢弃该帧并返回 `DEVICE_TOCTOU_RETRY_REQUIRED`。

风险评估将自动放行的低危操作与强制人工审批的高危操作严格分离。只读观测（经隐私过滤后）以及非破坏性 Tier-1 UIA 语义操作（`scroll`、`expand_collapse`、非提交类 `select`、非安全类 `toggle`、窗口聚焦/恢复），在目标不属于特权或通讯应用、控件与父对话框未命中高危词表且与上一片段之间未发生外部视觉漂移时自动放行，同时仍写入持久化的 `device-control/action` 审计记录。高危语义写入（支付、转账、删除、外部发送/发布、安装/卸载、凭据或系统修改）、全部 Tier-2 `PostMessage` 调用、全部 Tier-3 `SendInput` 键鼠调用，以及检测到外部漂移后的首次写操作，均强制走 [user-approval](../../../../packages/interaction/user-approval/README.zh.md) 代际绑定审批，并提供中英双语四要素 `displayReason`，明确写清目标应用与窗口、拟执行动作、命中的风险规则与潜在后果，以及后台语义或前台接管模式。

### `native/system` 的 Rust 原生升级

所有 Windows 原生增量能力继续留在既有 Rust `uia.node` PE32+ 载荷中，并在按 Agent 隔离、受外层超时强杀与退出确认约束的辅助进程中同步执行：

- `./uia`（[UIA 参考](../../../../native/system/docs/uia.md)）：新增 `Toggle`、`SelectionItem`、`ExpandCollapse`、`Scroll` 与 `Window` 五个模式，保持 `SetAutoSetFocus(false)`、单次消费快照、祖先与 PID 重验以及密码密文禁读；额外导出窗口相对坐标 `sensitiveRects` 供像素涂黑。
- `./capture`（[抓屏参考](../../../../native/system/docs/capture.md)）：新增基于 WGC `FrameArrived` 事件驱动的多帧突发管线，包含自适应静默收口（`quietMs` 默认 `250`，硬上限 `maxObserveMs` 默认 `1200`，均通过 `Config` 配置）、就地 BGRA 涂黑、`32x32` 分块 MAD 去重、64 位 dHash 跨片段衔接对齐（`aligned` 与 `external_drift_detected`）、坐标原点零偏移合成布局（高清稳态锚帧位于 `(0, 0)`，1:1 局部 ROI 时序带拼于正下方）以及可选稀疏 Set-of-Mark 徽章（上限 `40` 个可见可交互或无名控件，边缘碰撞避让）。
- `./input`（显式启用，默认关闭）：派发前校验进程完整性级别（`DEVICE_UIPI_BLOCKED`）；支持白名单 Classic Win32 `PostMessage`；Tier-3 `SendInput` 与 Worker 独占的低级钩子线程强耦合（`WH_MOUSE_LL` 通过 `LLMHF_INJECTED == 0` 识别物理鼠标移动 `>= 24px` 死区，`WH_KEYBOARD_LL` 捕获双击 `Esc` 或 `Pause`），毫秒级中止未发序列并返回 `DEVICE_INTERRUPTED_BY_USER`。
- `./overlay`：创建原生 `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE` 穿透预览 HUD，并强制验证 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`（系统拒绝排除抓屏时闭环失败），配色对齐白昼/黑夜主题强调色。

### 跨模态语义标签与 L0–L3 分级反馈

工具规范化结果持久化结构化 JSON 与 `ctx.attachments` 附件引用；纯函数 `output.render` 将裁剪后的语义树确定性渲染为标准 ASCII XML 标签（`<device_state>`、`<ui_tree>`、`<btn>`、`<input>`、`<chk>`、`<pwd>`、`<action_feedback>`、`<tree_diff>`、`<visual>`），使用与稀疏 SoM 徽章双向一致的短数字编号（`1..N`）及 `0..1000` 归一化窗口坐标（`coord="norm1000"`）。输出绝不包含单厂商私有控制 Token，所有屏幕不可信文本均经严格 XML 实体转义以防标签逃逸与提示词注入。

每次 `device_act` 后，本地 UIA 树差与 WGC 分块帧差在不改写历史附件的前提下自动选择最低够用反馈档位：当 UIA 差量完全解释所有变化块时，L0 仅回传树差、零图片；当存在树外瞬态视觉变化时，L1 仅附带 1:1 裁切的局部 ROI 多帧时序带；当发生大幅页面跳转、UIA 稀疏/空树或外部漂移时，L2 回传新语义树与高清稳态锚帧（配稀疏 SoM）；L3 允许调用方显式覆盖（`visual: "full"`、`som: false`）。

## Alternatives considered

**均等宫格全屏拼图（2x2 或 2x3 整窗缩略格）。** 在 `maxDimension` 限制下将整窗等比缩入宫格会压糊 12px 小字并引发子帧间坐标混淆；将高清稳态锚帧固定在 `(0, 0)` 并在下方拼接 1:1 ROI 时序带可同时保住文字清晰度与零偏移坐标。

**直接内嵌外部桌面代理或常驻守护进程（`DeskDive`、`Cua` computer-server、`Bytebot`、`Pinky` Go 核心）。** 引入独立运行时会重复建设代理循环、审批状态与会话审计日志，带回僵尸常驻进程或容器开销，并破坏按 Agent 隔离的 Worker 收敛与打包签名策略。

**从 UIA 静默降级到 `SendInput` 或切换 `CreateDesktopW` 隐藏桌面。** 静默坐标降级违背写操作显式归属原则且在焦点竞争下极易误点；Win32 隐藏桌面会导致现代 UWP 与 Electron 应用黑屏或挂起。

**在工具输出中注入模型私有 Grounding 控制 Token。** 厂商私有特殊 Token 会破坏通过 `ctx.llm` 自由切换模型的能力，且相比严格转义的标准 ASCII XML 标签引入更高的提示词注入风险。

## Acceptance criteria

- `packages/device-control/device-control` 达到 100% 单文件覆盖率，覆盖隐私拒绝表拦截、确定性低危自动放行与高危人工审批、中英双语四要素 `displayReason` 生成、防标签逃逸的 XML 转义、L0–L3 反馈选档、审批服务卸载中止以及假手机提供方契约测试。
- `native/system` 可移植 Rust 单测与 Windows 夹具实测（`DSH_UIA_TEST_FIXTURE`）验证新增的五个 UIA 模式、带窗口移动 TOCTOU 拒收的零泄漏 BGRA 密码涂黑、WGC 多帧分块去重与跨片段漂移检测、稀疏 SoM 布局、UIPI 拦截、物理鼠标/双击 `Esc` 急停中止以及 WGC 截图完全排除原生 HUD 像素。
- 无密钥录制会话快照与 Windows 11 实机运行确认 KV-Cache 纯追加前缀保持稳定、语义 XML 与 L0/L1 反馈带来可量化 Token 下降，并通过双主题 `conversation.approval.detail` 渲染、`build`、`test:coverage`、`doc-sync` 与 `verify-client-ui-i18n` 门禁。

## Risks

- 前台 `SendInput` 仍可能遭遇外部系统突发焦点抢占；将 Tier-3 动作与强制人工审批、外部漂移检测及低级物理急停强绑定可收紧爆炸半径，但无法使前台输入具备事务原子性。
- Windows UIPI 与 UWP/AppContainer 边界仍会阻止 Medium-IL Worker 操作提权目标；以 `DEVICE_UIPI_BLOCKED` 显式报错可避免静默空操作，但提权管理弹窗仍需用户手动处理。
- 直接替换 `windows-desktop` 旧桌面控制工具（`windows_uia_*`、`windows_capture_window`、`windows_ocr_window`）及对应配置键属于外部可感知的破坏性变更，需在同一里程碑内补充升级指南并同步更新连接器测试。
