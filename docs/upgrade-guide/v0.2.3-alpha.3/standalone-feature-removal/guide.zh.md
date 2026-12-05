---
kind: upgrade-guide
description: 独立发行版移除电脑操作、Stagehand、ACP 服务端、Python 包、自动更新、推荐、可选展示功能和遥测。
---
# 独立发行版功能删除

[English](guide.md) | 中文

## 变更

独立发行版移除电脑操作及其原生/MCP 提供方、Stagehand 浏览器提供方、对外 ACP 服务端和 `acp` profile，以及 Python SDK 和 wheel 发布链。Playwright、Chrome DevTools 浏览器提供方、调用外部 ACP agent 的子代理适配器及 TypeScript SDK 继续保留。

桌面自动更新、强制更新、渠道选择和上游发布链已移除，桌面版本改为手动安装更新。本 fork 的 Windows x64 无签名发布工作流继续保留。

回答后的创建/插件推荐与行动卡片、技能徽章、推理文本翻译、根据全部提示持续更新会话标题的可选 bundle，以及面向用户的会话检查器已移除。默认根据首条提示生成标题的功能保留。

会话日志与已安装插件清单上传、OpenTelemetry 导出器、产品行为统计、匿名标识，以及联系表单的账户/设备信息自动预填已移除。反馈只保存在本地会话记录中。模型请求仍会发送推理所需的消息和附件。Office 及其内置 Python 运行时继续保留。

## 迁移

1. 手动安装新的 Windows 桌面安装包，之后的版本也使用相同的手动安装方式更新。
2. 从自定义插件中删除对已移除包的依赖。Stagehand 使用场景改用保留的 Playwright 或 Chrome DevTools 提供方。对外 `dsh acp` 集成改用 TypeScript SDK 或 CLI；调用外部 ACP agent 的子代理适配器不受影响。
3. Python SDK 使用者改用 TypeScript SDK 或 CLI。本发行版不再提供替代 Python wheel。
4. 旧版本内置的可选 bundle 及其已知配置行会在启动时过滤，现有 profile patch 文件保持不变。可按需自行整理失效配置；无关的配置错误仍按原规则报告。
5. 打开已有会话并新建会话，确认正常使用。已发布的行动卡片、电脑操作和上传回执数据仍可作为历史数据读取，恢复记录不会执行已移除功能。已有会话文件不会删除。
