---
description: "可选的 Windows 本机智能体注册表发现，通过精确启动参数固定与既有 MCP 管理器管理生命周期。"
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-windows-registry

[English](README.md) | 中文

## 概述

此可选 Cordis 插件发现显式选定的 Windows On-device Agent Registry（ODR，本机智能体注册表）条目，并将经过核对的 stdio 启动命令注册到 `mcp-manager`。默认使用有界工具搜索。注册表中已安装某个条目，不代表允许启动对应服务器。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

与本地 `subprocess` provider 和 `mcp-manager` 一起挂载此插件。显式指定工作目录，并把每个经过核对的注册表条目的精确命令及参数数组写入选定列表。以下配置是模板；请替换为已在目标机器核对的路径与注册表名称。

```yaml
- name: '@deepseek-ai/dsh-mcp-windows-registry'
  config:
    cwd: 'C:\AgentWorkspace'
    dialect: mcp
    server:
      registryName: com.example.notes
      serverName: notes
      command: 'C:\Program Files\Example\notes-mcp.exe'
      args: ['--stdio']
    toolLoading: search
```

省略 `server` 或将其设为 `null` 时，发现功能保持关闭。每个选定服务器使用单独的 Loader 行，以便独立配置、禁用与卸载。选定服务器后，默认 `command: odr.exe` 执行 `odr mcp list`；若已安装的预览版实现的是 `odr list`，请明确设置 `dialect: legacy`。适配器不会试探执行不同命令。[Microsoft ODR CLI 参考](https://learn.microsoft.com/en-us/windows/ai/mcp/odr-tool)与[宿主快速入门](https://learn.microsoft.com/en-us/windows/ai/mcp/quickstart-mcp-host)说明了这些仍在演进的预览接口；启用前请核对已安装的 Windows 版本、注册表 CLI、包身份和权限。

`timeoutMs` 默认 10,000，`shutdownTimeoutMs` 默认 5,000，`graceMs` 默认 1,000，`maxBytes` 默认 262,144，`maxServers` 默认 256。列表必须返回完整、有界的 JSON。适配器只接受已经解析的 `manifest.server.mcp_config` stdio 命令；重复名称、未解析变量、非空环境变量字典和平台覆盖配置均会被拒绝。需要这些功能的条目，应继续把凭证保留在正常的 Host 侧 MCP 配置中。

<a id="understand-the-implementation"></a>
## 理解实现

此插件负责有界注册表子进程、解析、一个选定启动命令及其注册生命周期。平台适配器保持内部实现，不扩展通用 MCP 客户端入口；`mcp-manager` 保留连接、重连、工具准入和清理职责。发现只列出元数据；只有显式固定的选定项才会通过既有管理器启动。

发布注册前，先检查该选定项。条目不存在、可执行文件或参数发生变化、本地服务器名称已被占用，都会拒绝激活。注册前必须确认列表子进程结束；取消和插件卸载会中止等待中的发现。禁用插件会注销其选定的服务器。服务器调用仍遵循正常的 Harness 工具策略与审批。固定的是清单中的命令与参数字符串，不是可执行文件字节或签名证书。优先使用经过核对的可执行文件绝对路径；相对命令仍由部署环境解析。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 受管 MCP 发现

#### 模型看到的内容

适配器不会增加提示节或独立工具 schema。默认 `search` 模式下，已注册的服务器暴露正常的 `mcp__<server>__search_tools` 与 `mcp__<server>__load_tools` 工具。工具搜索、加载和后续步骤执行均保留 [MCP 客户端的行为](../mcp-client/README.zh.md)。

#### Token 影响

初始 schema 成本是每个选定服务器现有的有界搜索／加载工具对，而非所有被发现服务器的完整工具目录。注册表清单不会注入模型上下文。

#### KV Cache 影响

加载或卸载选定服务器会改变正常的 MCP 声明。注册表列表查询本身不会改写模型消息或工具历史。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- ODR 和 Windows Agent Connectors 属于预览集成。此包支持文档中的 JSON stdio 形式，不覆盖全部 MCPB 清单变体、注册表图形界面或未来协议。
- 它不会安装 Windows 功能、注册应用、获取凭证、请求提权或授予包身份。不支持的平台和 CLI 方言会明确报错。
- 真实 Loader 测试只替换外部注册表列表，验证受管 MCP 启动与移除；Windows 注册表发现仍需目标机器验证。
