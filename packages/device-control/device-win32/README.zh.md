---
description: "Windows 11 设备控制提供方（win32:local），在 ctx.deviceControl 上注册隔离的 UIA、WGC 捕获/突发/OCR、UIPI 受控输入和 WDA_EXCLUDEFROMCAPTURE 叠加层工作进程。"
kind: "package-reference"
---

# @deepseek-ai/dsh-device-win32

[English](README.md) | 中文

## 概述

将此提供方与 [`@deepseek-ai/dsh-device-control`](../device-control/README.zh.md) 并列挂载，以将本地 Windows 11 桌面注册为 `win32:local`。它将阻塞式 UI Automation、Windows Graphics Capture、本地 `Windows.Media.Ocr`、Tier-2 窗口消息、Tier-3 `SendInput` 以及 `WDA_EXCLUDEFROMCAPTURE` HUD 叠加层隔离在可销毁的宿主本地 Node 辅助进程中，并配合只读的 PowerShell 窗口枚举器运行。非 Windows 宿主会直接退出且不注册提供方。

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

在挂载 `device-control` 和 `tool-device-control` 后启用此提供方。高权限或可选能力（`ocr`、`input.allowTier2PostClick`、`input.allowTier3SendInput`、`overlay`、`desktopDrive`）默认保持关闭。

```yaml
- name: '@deepseek-ai/dsh-device-control'
  config:
    enableMutations: true
- name: '@deepseek-ai/dsh-device-win32'
  config:
    capture:
      enabled: true
    ocr:
      enabled: false
    input:
      allowTier2PostClick: false
      allowTier3SendInput: false
    overlay:
      enabled: false
      theme: day
    desktopDrive: false
```

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-device-win32)列出了全部字段与限制。无效的跨字段组合（`uia.maxScanNodes < uia.maxNodes`、未开启 `ocr.enabled` 却开启 `ocr.fallbackForEmptyTree`、非法 BCP-47 `ocr.language`、空或含 NUL 的 `allowedPostClickClasses` 项）会在加载时以 `DEVICE_INVALID_ARGS` 失败。

### 生命周期与工作进程

在 Windows 上，插件要求 `ctx.subprocess.supportsHostNodeWorkers`，并在调用 `ctx.deviceControl.registerProvider(provider)` 之前探测 UIA、捕获（启用时）和 OCR（启用时）。独立的工作进程类型确保同步 UIA、WGC 捕获/突发/OCR 以及输入/叠加层互不阻塞，也不阻塞宿主事件循环。写入动作遇到不确定的传输失败时会以 `DEVICE_OUTCOME_UNKNOWN` 闭锁失败，且绝不自动重试。

### 只读桌面驱动器

设置 `desktopDrive: true` 可将已接受的 `device_inspect` 结果镜像至持久 PowerShell 会话中的 `desktop:\windows\<decimal HWND>\tree.json`。任何后续 `device_act`、过期或所有者销毁都会使缓存失效。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

`Win32DeviceProvider` 为每次快照分配紧凑的数字 `shortId`（`"1".."N"`），并在提供方内部保存 `shortId -> UiaElementId` 映射供 `act` 单次消费。密码控件始终将 `name` 和 `state` 清空，并在编码前生成 `sensitiveRects` 供 WGC 遮蔽。

`capture_burst` 直接从 `ctx.deviceControl.config` 读取突发与 Set-of-Mark 预算，传递按目标记录的 `prevEndHash`，通过 `ctx.attachments.saveImage` 持久化非静态 PNG 合成图，并将原生错误码（`INPUT_UIPI_BLOCKED`、`INPUT_INTERRUPTED_BY_USER`、`CAPTURE_TOCTOU_RETRY_REQUIRED`、`UIA_STALE_SNAPSHOT`）转换为强类型 `DeviceControlError` 错误码。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [设备控制子系统](../../../docs/subsystems/device-control.zh.md) — 共享网关词汇、隐私拒绝列表、风险分层与反馈规划。
- [设备控制工具](../tool-device-control/README.zh.md) — 挂载在 `ctx.deviceControl` 上的四个面向模型的工具。
- [Windows 桌面连接器](../../connector/windows-desktop/README.zh.md) — 与 GUI 控制分离保留的 Office COM、剪贴板、CIM 查询和通知能力。

-----

<a id="model-experience"></a>
## 模型体验

### 快照 ID 与反馈

#### 模型看到的内容

本提供方不注册任何工具，也不添加系统提示词文本。模型仅在网关筛选后通过 [`@deepseek-ai/dsh-tool-device-control`](../tool-device-control/README.zh.md) 看到其快照、遮蔽后的截图与动作后突发分段，控件元素使用相对于窗口的紧凑数字 `shortId`（`"1"`、`"2"` 等）、`norm1000` 坐标以及脱敏的密码条目。

#### Token 影响

数字 ID 使 `<device_state>` XML 比原生运行时 ID 更简短。

#### KV 缓存影响

无直接影响；XML 格式与反馈分层由网关和工具消费方负责。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- 预留的移动端动作（`touch_tap`、`touch_swipe`、`touch_long_press`、`device_key`、`launch_app`）始终以 `DEVICE_UNSUPPORTED_ACTION` 拒绝。
- 窗口枚举使用固定的 PowerShell `-MTA` 辅助进程，而非原生扩展导出。
- 本地 `Windows.Media.Ocr` 要求 Windows 包身份与已安装的识别语言。
- 高完整性级别的目标窗口会被 UIPI 以 `DEVICE_UIPI_BLOCKED` 拒绝。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
