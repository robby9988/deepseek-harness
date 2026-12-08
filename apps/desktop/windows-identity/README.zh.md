---
description: "构建可选的已签名 Windows 身份包，为本地 OCR 和通知授权提供支持，同时保留桌面安装程序。"
---

# Windows 包标识

[English](README.md) | 中文

## 范围

本参考文档定义[Windows 桌面自动化](../../../packages/connector/windows-desktop/README.zh.md)使用的可选身份包。普通 NSIS 构建仍不具有包标识。`DSH_DESKTOP_WINDOWS_IDENTITY_CONFIG` 让已签名的 Windows 构建包含稀疏 MSIX 包、最终可执行文件标识元数据以及安装程序的当前用户注册流程。不会自动安装或授予驱动、开发者模式设置、证书信任、通知权限或提权。

`Windows.Media.Ocr` 需要包标识，但不需要 NPU。通知访问还需要清单中的 `userNotificationListener` 能力和用户授权决定。打包的权限应用拥有真正的 UWP `CoreWindow`，从该 UI 线程异步调用 `RequestAccessAsync`。Electron、后台工作进程和安装程序均不申请授权。参见 Microsoft 的[外部位置包标识流程](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps)、[桌面 WinRT 限制](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/desktop-to-uwp-supported-api)和[通知监听器指南](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/notification-listener)。

## 构建输入

使用已有 Windows 打包机器，准备 Windows SDK 的 `mt.exe` 和 `MakeAppx.exe`、固定版本的 Rust 工具链以及 MSVC。全部现有[签名要求](../windows-signing/README.zh.md)仍然适用，包括受监督的硬件尝试互锁。在桌面打包之前构建可选授权程序；仅需 OCR 的身份包可省略 `consentExecutable` 和 `consentDisplayName`。

```powershell
node apps/desktop/windows-identity/build-consent.mjs --arch x64 --out C:\build\dsh-notification-consent.exe
```

将以下公开 JSON 放在检出目录之外，把示例标识替换为发布证书的精确 Subject，提供符合声明尺寸的已有 PNG 资源，并列出所有需要包标识的可执行文件。尤其需要包含桌面辅助工作进程实际使用的宿主 Node/Electron 可执行文件。`executables` 中的路径相对于物化后的应用目录，使用 `/`，且不得指向 ASAR 内部。配置中不包含密钥、密码或签名命令。

普通桌面宿主及其原生辅助工作进程使用设置了 `ELECTRON_RUN_AS_NODE=1` 的主 Electron 可执行文件，因此下方的 `Desktop` 条目必不可少。`Runtime` 条目覆盖直接使用内置 Node 可执行文件的情况。应对照实际目标应用目录核实两条路径。

```json
{
  "name": "Example.Harness",
  "publisher": "CN=Example",
  "version": "1.0.0.0",
  "architecture": "x64",
  "displayName": "DeepSeek Harness",
  "publisherDisplayName": "Example",
  "executables": [
    { "id": "Desktop", "path": "DeepSeek Harness.exe" },
    { "id": "Runtime", "path": "resources/runtime/primary-runtime/dependencies/node/bin/node.exe" }
  ],
  "mt": "C:\\SDK\\mt.exe",
  "makeAppx": "C:\\SDK\\MakeAppx.exe",
  "assets": {
    "logo": "C:\\assets\\logo.png",
    "square44": "C:\\assets\\44.png",
    "square150": "C:\\assets\\150.png"
  },
  "consentExecutable": "C:\\build\\dsh-notification-consent.exe",
  "consentDisplayName": "DeepSeek Harness notification access",
  "commandTimeoutMs": 60000
}
```

在 `.env.windows` 或所选机器预设中，把 `DSH_DESKTOP_WINDOWS_IDENTITY_CONFIG` 设为此 JSON 的绝对路径。普通打包入口会把该公开设置传递给 electron-builder。未签名和非 Windows 构建会拒绝它。`architecture` 接受 `x64` 或 `arm64`，且必须与所选目标一致；普通桌面打包目标矩阵仍决定哪些产物可构建。

## 组装与签名

应用目录物化完成后，身份构建器提取每个可执行文件的现有清单，使用 `mt.exe` 合并匹配的 `msix` 元素，然后通过现有受监督签名器对改动后的副本重新签名。它保留原始构建输入，并阻止旧运行时签名覆盖新标识。可选授权程序和资源与 `AllowExternalContent`、`runFullTrust`、`unvirtualizedResources` 一同打包；只有包含授权程序时才声明通知能力。

资源和已签名授权程序在 MSIX 内部与外部应用目录中均使用独立的相对目录 `resources/windows-identity/payload`。构建器在两处发布相同字节，让外部位置激活和视觉资源解析都能找到文件，同时不改动已有应用资源。

MSIX 要求在签名期间完成时间戳；Microsoft 的[包签名文档](https://learn.microsoft.com/en-us/windows/win32/appxpkg/how-to-sign-a-package-using-signtool)不支持之后单独执行 `timestamp`。因此 MSIX 分支仅执行一次签名和时间戳操作，验证发布者信任、时间戳和配置证书，然后原子发布已签名文件。任何硬件、时间戳或验证失败都会停止签名队列并保留证据，不会重试私钥操作。PE 签名保留原有时间戳完成流程。

最终安装程序包含 `resources/windows-identity/identity.msix`、其 SHA-256 注册描述以及当前用户注册脚本和策略。包 Publisher 必须与可信签名证书的 Subject 精确匹配。执行任何部署操作前，脚本会验证签名和摘要，然后把已签名包内有大小限制的 `AppxManifest.xml` 中的标识、版本、架构和通知能力与描述文件逐项比较。大于 64 MiB 的身份包会被拒绝。代码不会导入证书或改变机器信任配置。

## 安装与授权

每用户 NSIS 钩子把已签名包注册到应用的精确安装目录。注册失败会阻止安装完成，并在安装详情中报告。需要 Windows build 19041 或更新版本。每次发布都应递增四段身份版本：注册流程会明确拒绝已安装的相同或更新版本，不会自动删除或降级。重新安装相同版本需要先显式取消注册。手动卸载会检查精确包名、发布者、版本、架构和当前用户外部位置，再按查询所得的完整包名移除；遇到更新版本或其他安装目录则拒绝。更新仅接受同一路径下匹配的旧身份，并在新版本注册前保留它。修改身份名称、切回无包标识构建或放弃失败安装时，需要显式移除旧标识。

AppX 注册与安装程序的文件回滚属于两个独立事务。如果注册超时或无法确认操作后的状态，即使安装报告失败，包也可能已经注册。恢复前应检查当前用户的包标识、版本和外部位置，再恢复匹配的安装或显式移除精确归属的注册。安装程序不会猜测状态、通过删除重试或移除其他发行版本的注册。

安装后若要申请通知权限，可从开始菜单打开已安装的通知授权应用，也可通过随附脚本激活其包入口：

```powershell
powershell.exe -NoProfile -File "C:\Apps\DeepSeek Harness\resources\windows-identity\register.ps1" -Action RequestPermission -InstallRoot "C:\Apps\DeepSeek Harness"
```

前台应用先解释访问范围并提供继续或取消按钮，然后显示 Windows 权限提示。Allowed、Denied、Unspecified 和申请错误均在本地展示。它不会读取通知、修改连接器配置或转发消息。授权后，启用连接器通知设置并重启或重新加载连接器。操作系统撤销权限后，原生读取会停止；拒绝决定必须在 Windows 设置中修改，连接器无法绕过。

## 验证范围

可移植测试验证公开配置、清单转义与能力选择、已签名清单与描述文件的绑定、版本与位置归属、原子发布以及失败时只保留一次签名尝试。注册策略测试执行实际 PowerShell 策略。Windows 目标 Rust 检查覆盖原生 API 和授权应用类型。它们不证明 Windows SDK 清单验收、CoreWindow 激活、稀疏包授权共享、可信签名、安装或性能。分发启用身份的构建前，需要使用实际辅助可执行文件路径，在已签名的 Windows x64/arm64 产物上验收这些行为。
