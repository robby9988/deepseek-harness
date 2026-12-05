---
kind: upgrade-guide
description: 普通 Windows 子进程的消费方需要用 NativeWindowsJob 替换原始 Koffi 进程与 Job 句柄，并打包其 Rust Node-API 二进制文件。
---
# Windows Job 句柄由原生对象持有

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-win32-process` 用 Rust Node-API 对象替换普通进程的 Koffi 导出。使用这些导出的自定义消费方和从源码打包的维护者需要调整。`spawnNativeWindowsJob()` 返回带进程 id 和生命周期方法的 `NativeWindowsJob`；原始进程与 Job 句柄保留在 Rust 内部。`CurrentTokenProcessSpawnOptions` 继续接收已解析的可执行文件、命令参数、完整环境以及由 runner 持有的 stdio 描述符。

受限令牌 ACL 沙箱保留其 Koffi 操作。公共子进程结果、私有 runner IPC 协议和持久化 Session 格式不变。已安装应用使用打包的二进制文件；用户安装时不编译 Rust。

## 迁移

1. 按下表替换普通进程调用，并继续在隔离的 Node runner 内创建进程：

   | 已移除的导出或调用 | 替代调用 |
   |---|---|
   | `spawnCurrentTokenJobProcess(api, options)` | `spawnNativeWindowsJob(options)` |
   | `probeCurrentTokenJobSupport(api)` | `probeNativeWindowsJobSupport()` |
   | `pollProcessExit(api, process)` | `owner.pollProcessExit()` |
   | `isJobEmpty(api, job)` | `owner.isJobEmpty()` |
   | `terminateJob(api, job, code)` | `owner.terminate(code)` |
   | `closeHandleChecked(api, process, detail)` | `owner.closeProcess()` |
   | `closeHandleChecked(api, job, detail)` | `owner.closeJob()` |

2. 将普通进程路径中的 `CurrentTokenProcessBindings` 和原始句柄存储替换为 `NativeWindowsJob`。`Win32ProcessBindings` 不再提供 `createProcessW`、`queryInformationJobObject` 或 `terminateJobObject`。继续分别处理直接进程退出和整个 Job 为空：关闭 Job 会终止剩余后代进程。原生失败仍使用带 `api` 和 `win32Code` 的 `Win32Error`。
3. 在 Windows 上从源码构建时，安装 `packages/subprocess/win32-process/native/rust-toolchain.toml` 指定的 Rust 版本（当前为 `1.100.1`）、MSVC C++ 构建工具和 Windows SDK。安装匹配的 MSVC Rust 目标后，运行 `pnpm --filter @deepseek-ai/dsh-win32-process build:native --arch x64`，或使用 `--arch arm64`。脚本静态链接 CRT。
4. 打包该包中的 `native/prebuilds/win32-<arch>/dsh_windows_job.node` 及其相邻的 `dsh_windows_job.json`。按选定架构运行 `pnpm --filter @deepseek-ai/dsh-win32-process verify:native --arch x64`。自定义打包流程必须处理 `dsh.native`；二进制文件缺失或不兼容时，原生加载器不会回退到 Koffi。
5. 在 Windows 上通过 `subprocess-local/tests/native-windows.spec.ts` 和 `control.spec.ts` 验证直接进程退出、后代清理以及继承控制管道的数据传输。句柄归属的限制见[包文档](../../../../packages/subprocess/win32-process/README.zh.md)。现有会话数据无需迁移。
