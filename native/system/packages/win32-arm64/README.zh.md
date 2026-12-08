---
description: "为 Windows arm64 提供预编译 UI Automation 与窗口捕获 Node-API 绑定。"
kind: "package-library"
---
# @deepseek-ai/node-addon-system-win32-arm64

[English](README.md) | 中文

此平台包提供 `bin/uia.node`，供 `@deepseek-ai/node-addon-system/uia` 和 `@deepseek-ai/node-addon-system/capture` 使用的稳定 Node-API v8 addon。它不包含 JavaScript 加载器或安装构建脚本。Windows arm64 原生工作流负责构建、安装后产物、UI Automation 与窗口捕获验证。线程与操作限制见 [UIA 参考](../../docs/uia.md) 和 [捕获参考](../../docs/capture.md)。
