# Agent Note: 独立发行版功能删除

Status: implemented

[English](2026-12-05-standalone-feature-removal.md) | 中文

## Problem

独立 fork 携带的可选执行后端、展示插件、发布设施和上报链路超出了仓库所有者选定的产品范围。只禁用配置行仍会把依赖、安装包载荷、IPC 端点和配置界面留在发行版中。同时，会话历史和既有 profile 文件的寿命长于产生它们的插件。

## Decision

从源码和装配中移除电脑操作、Stagehand、对外 ACP 服务端、Python SDK/wheel 发布、桌面更新分发及其上游 publisher、推荐/行动卡片、徽章、推理翻译、根据全部提示更新标题的可选方案，以及面向用户的会话检查器。

移除会话日志和插件清单上传贡献器、产品行为统计、OpenTelemetry 服务、匿名身份生成，以及请求关联头。本地反馈继续作为会话事件保存。联系链接不附带自动采集的账户或设备信息。现有 pi-ai 补丁同时移除遥测上下文接口及其无用依赖。

保留 Playwright/DevTools 浏览器操作、Office（包括共享纹理和 Python 运行时）、本地子代理、调用外部 ACP agent 的适配器、TypeScript SDK、认证、权限、取消和本地持久化。本 fork 的 Windows 安装器通过现有无签名 GitHub 发布工作流分发，使用手动更新。

profile 装配时过滤退役 bundle 和已知功能行，普通插件缺失仍按原规则报告错误，不改写 profile patch 文件。已发布的不可忽略事件和消息来源仅在 Session 包保留历史数据声明，不装配执行器、界面渲染器、上传器或 Remote 服务，不改变会话格式版本。

## Alternatives considered

**禁用插件。** 这会继续保留仓库所有者明确要求删除的依赖、公开配置和可执行入口。

**删除历史事件声明。** 已发布的不可忽略记录会变成无效数据，导致旧会话无法打开。读取旧数据属于继续保留的持久化契约。

**删除全部 Python 或 ACP 组件。** Office 独立使用 Python 运行时，保留的 ACP 子代理适配器负责调用外部 agent。删除它们会超出本次范围。

## Consequences

被移除的工具及公开 SDK/服务端入口不再可用。重新引入需要明确的产品决定和经过审查的实现，不能通过恢复禁用开关完成。用户手动安装桌面新版本，Python/ACP 服务端集成需要迁移到保留的接口。

验证覆盖旧 profile 的真实 Loader 启动、历史会话恢复、保留的浏览器和 Office 装配，以及不附带额外上传或标识的模型请求。[升级指南](../../../../docs/upgrade-guide/v0.2.3-alpha.3/standalone-feature-removal/guide.zh.md)记录用户迁移步骤。
