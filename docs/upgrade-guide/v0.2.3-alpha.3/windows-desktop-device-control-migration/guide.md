---
kind: upgrade-guide
description: Windows GUI control tools and config keys move from @deepseek-ai/dsh-windows-desktop to the device-control gateway packages.
---
# Windows GUI control moves to device-control packages

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-windows-desktop` drops its GUI automation surface (`uia`, `capture`, `ocr`, and `desktopDrive` config blocks, plus `windows_uia_snapshot`, `windows_uia_invoke`, `windows_uia_set_value`, `windows_capture_window`, and `windows_ocr_window` tools). Deployments and presets that configure those blocks or call those tool names are affected.

`@deepseek-ai/dsh-windows-desktop` retains Office COM, clipboard, CIM query, and notification tools (`windows_desktop_query`, `windows_office_list`, `windows_excel_read`, `windows_excel_write`, `windows_word_outline`, `windows_outlook_draft`, `windows_clipboard_write`, and `notifications`). GUI control moves to `@deepseek-ai/dsh-device-control`, `@deepseek-ai/dsh-device-win32`, and `@deepseek-ai/dsh-tool-device-control`.

## Migration

1. Remove `uia`, `capture`, `ocr`, and `desktopDrive` from every `@deepseek-ai/dsh-windows-desktop` configuration block in your `cordis.yml` and overlays.
2. Mount the replacement gateway stack: `@deepseek-ai/dsh-device-control` (with `enableMutations: true` if actions are needed), `@deepseek-ai/dsh-device-win32` (moving `capture`, `ocr`, and `desktopDrive` options there), and `@deepseek-ai/dsh-tool-device-control`.
3. Update prompts, scripts, and automation expecting the removed tool names:

   | Removed tool | Replacement |
   |---|---|
   | `windows_uia_snapshot` | `device_list`, then `device_inspect` |
   | `windows_uia_invoke` | `device_act` (`type: 'invoke'`) |
   | `windows_uia_set_value` | `device_act` (`type: 'set_value'`) |
   | `windows_capture_window` | `device_capture` |
   | `windows_ocr_window` | `device_win32.ocr.fallbackForEmptyTree: true` with `device_inspect` |

4. Keep `@deepseek-ai/dsh-windows-desktop` only if you use Office COM, clipboard writes, CIM system queries, or Windows toast notifications.
5. Verify your updated composition loads cleanly and registers `device_list`, `device_inspect`, `device_capture`, and `device_act`. Existing persisted Session logs require no migration.
