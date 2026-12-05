---
description: "构建供手动安装的完整 Desktop 安装包，保留显式版本、运行时校验和可选本地签名。"
---

# Desktop 打包

[English](README.md) | 中文

## Windows x64 独立构建

在 Windows x64 检出目录中使用仓库固定的 Node 和 pnpm 工具链：

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/desktop run package:win:x64:unsigned --standalone
```

此模式使用 fork 标识 `io.github.robby9988.deepseek-harness.standalone`、产品名 **DeepSeek Harness Robby9988**，生成未签名安装器。它不读取官方发布预设或签名凭据。输出位于 `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/`。

添加 `--check` 执行配置和工具链预检，添加 `--dir` 生成解包应用。保留的 [Windows 发布工作流](../../../.github/workflows/fork-windows-release.yml)构建同一分发版本；[发布恢复工作流](../../../.github/workflows/fork-windows-release-recover.yml)处理其保留产物。安装通过手动完成。

## 发布版本

省略 `--build-version` 时使用仓库产品版本。显式版本必须保留经过校验的产品版本前缀：预发布基础版本追加 `.YYYYMMDD.index`，稳定基础版本追加 `-test.YYYYMMDD.index`。新的分发构建应选用新的完整版本。打包命令不再从远程发布存储发现可用版本。

```sh
pnpm --dir apps/desktop run package:win:x64:unsigned --standalone --build-version <version>
```

所选版本进入安装器文件名和已安装应用，仓库 manifest 不变。包 manifest 记录 `dshBuildCommit` 和 `dshBuildDirty`；未使用 `--skip-notarization` 的签名安装器构建完成后写入 `build-info-<target>.json`，记录目标、版本、Git 提交，以及检出目录是否包含未提交更改。运行时验证仍会在打包前检查内置产品版本和文件清单。

## 本地平台配置

本地 Windows 签名构建读取 `.env.windows`，本地 macOS 签名构建读取 `.env.macos`。复制 `apps/desktop` 中相应的 `.example` 文件，填写本地应用、签名、registry 和性能设置。这些文件不会进入安装包。凭据路径相对于声明它的文件解析，值不进行 shell 展开。

已有机器预设仍可通过 `DSH_PACKAGING_CONFIG_DIR` 和 `DSH_PACKAGING_PRESET` 提供本地设置。公共预设只接受应用、registry、缓存和并发设置，签名凭据位于独立的平台 secret 文件。未签名 Windows 和仅准备 Windows 构建不读取签名凭据；未签名 macOS 构建使用本地默认配置。

保留的平台构建命令：

```sh
pnpm --dir apps/desktop run package:win:x64
pnpm --dir apps/desktop run package:mac:arm64
pnpm --dir apps/desktop run package:mac:x64
pnpm --dir apps/desktop run package:mac:arm64:unsigned
```

Windows x64 安装包需要 Windows x64 构建主机。macOS arm64 需要 Apple Silicon；macOS x64 可使用 Intel 或装有 Rosetta 的 Apple Silicon。Linux 不是支持的安装器目标。Windows 签名构建保留证书、硬件令牌、时间戳和安装器检查；macOS 签名构建保留代码签名和公证校验。本地签名配置见 [Windows 签名](../windows-signing/README.zh.md)。

## 运行时归属与校验

每个目标在 `.desktop-build/targets/<target>/` 下拥有自己的包输入、运行时、包集合、解包应用和产物。将 `DSH_DESKTOP_PACKAGE_CACHE_DIR` 设为绝对路径可跨检出目录复用下载和包缓存。共享下载保留完整性校验，可变目标输出保持独立。

安装包包含 CLI 运行时、Web 前端、私有 Desktop Host、主运行时和选定的插件包。`apps/cli` 与 `apps/web` 是 Desktop 必需的运行时输入。Office 共享纹理、内嵌浏览器、普通账户登录和 API Key 引导继续保留。`prepare-package-set.ts` 按目标操作系统和架构筛选可选原生包。

打包完成前会验证运行时文件清单和版本、Windows ASAR 解包与原生签名，以及共享纹理 addon。Python SDK 与 wheel 发行删除后，原生 addon 准备、Office 资源、终端命令和主运行时的 Python 依赖仍是必需输入。

## 手动安装验证

运行替换安装器前，先从托盘或应用菜单退出正在运行的应用。检查安装行为时使用一次性配置或测试系统账户。确认启动、显示版本、账户或 API Key、终端工具、浏览器、Office 渲染、正常退出和可识别的历史会话。核对本轮实际使用的发布产物哈希。[Desktop 本地验证](../tests/README.zh.md)说明保留的自动覆盖和手动验收边界。
