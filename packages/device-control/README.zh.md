---
description: "device-control 包组：与设备无关的网关，为 Windows 11 与预留的移动端提供方执行隐私筛查、风险分级、反馈规划与设备动作审计。"
kind: "package-group"
---

# packages/device-control

[English](README.md) | 中文

## 概述

设备控制相关包让模型通过一个网关检查并操作桌面或移动设备。网关拥有隐私拒绝列表、风险分级、审批流程、反馈规划与审计记录，因此每个提供方都共享相同的防护措施。将服务与一个提供方一起挂载；在部署启用之前，变更操作保持禁用。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

挂载共享服务，并为每个设备标识注册恰好一个提供方。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`device-control`](device-control/README.zh.md) | 服务定义：提供方注册、隐私与风险网关、反馈规划、语义 XML | `ctx.deviceControl` |
| [`device-win32`](device-win32/README.zh.md) | 服务提供方：基于隔离 UIA、WGC 捕获/突发/OCR、输入与叠加层辅助进程的 Windows 11 `win32:local` | 注册至 `ctx.deviceControl` |
| [`tool-device-control`](tool-device-control/README.zh.md) | 消费方：四个面向模型的工具（`device_list`、`device_inspect`、`device_capture`、`device_act`） | 注册至 `ctx.tools` |

<a id="related-documentation"></a>
## 相关文档

- [设备控制子系统](../../docs/subsystems/device-control.zh.md) — 标识符、目标、快照、动作联合类型与网关规则。
- [审批子系统](../../docs/subsystems/approval.zh.md) — 高风险设备动作如何获得人工决定。
- [Windows 桌面连接器](../connector/windows-desktop/README.zh.md) — 本网关旨在替换其 GUI 控制路径的现有 Windows 访问插件。

<a id="dev-note"></a>
## 开发备注

无。
