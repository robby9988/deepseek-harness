---
kind: upgrade-guide
description: Windows GUI 控制工具与配置项从 @deepseek-ai/dsh-windows-desktop 迁移至设备控制网关包组。
---
# Windows GUI 控制迁移至 device-control 包组

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-windows-desktop` 移除 GUI 自动化接口（`uia`、`capture`、`ocr`、`desktopDrive` 配置块，以及 `windows_uia_snapshot`、`windows_uia_invoke`、`windows_uia_set_value`、`windows_capture_window`、`windows_ocr_window` 工具）。配置这些字段或调用这些工具名称的部署与预设受影响。

`@deepseek-ai/dsh-windows-desktop` 保留 Office COM、剪贴板、CIM 查询与通知工具（`windows_desktop_query`、`windows_office_list`、`windows_excel_read`、`windows_excel_write`、`windows_word_outline`、`windows_outlook_draft`、`windows_clipboard_write` 和 `notifications`）。GUI 控制迁移至 `@deepseek-ai/dsh-device-control`、`@deepseek-ai/dsh-device-win32` 和 `@deepseek-ai/dsh-tool-device-control`。

## 迁移

1. 从所有 `cordis.yml` 与 overlay 中的 `@deepseek-ai/dsh-windows-desktop` 配置块删除 `uia`、`capture`、`ocr` 和 `desktopDrive`。
2. 挂载替代网关栈：`@deepseek-ai/dsh-device-control`（如需执行动作则设 `enableMutations: true`）、`@deepseek-ai/dsh-device-win32`（将 `capture`、`ocr`、`desktopDrive` 选项迁至此包）以及 `@deepseek-ai/dsh-tool-device-control`。
3. 更新依赖旧工具名称的提示词、脚本与自动化：

   | 已移除工具 | 替代方案 |
   |---|---|
   | `windows_uia_snapshot` | 先调用 `device_list`，再调用 `device_inspect` |
   | `windows_uia_invoke` | `device_act`（`type: 'invoke'`） |
   | `windows_uia_set_value` | `device_act`（`type: 'set_value'`） |
   | `windows_capture_window` | `device_capture` |
   | `windows_ocr_window` | 在 `device_win32` 中启用 `ocr.fallbackForEmptyTree: true` 后调用 `device_inspect` |

4. 仅在需要 Office COM、剪贴板写入、CIM 系统查询或 Windows 通知时保留 `@deepseek-ai/dsh-windows-desktop`。
5. 验证更新后的组合可正常加载并注册 `device_list`、`device_inspect`、`device_capture`、`device_act`。已有持久化 Session 日志无需迁移。
