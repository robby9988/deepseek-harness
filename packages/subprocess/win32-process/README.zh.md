---
description: "面向实现或排查 Windows ACL 沙箱与普通子进程 Job runner 的维护者，说明底层 Win32 进程原语。"
kind: "package-library"
---

# @deepseek-ai/dsh-win32-process

[English](README.md) | 中文

## 概述

供 Windows ACL 沙箱与普通子进程 Job runner 消费的底层 Win32 进程库。Rust 通过 Node-API 持有普通进程与 Job 句柄；受限令牌沙箱保留共享 Koffi 绑定。本库不决定沙箱策略或公共子进程行为。维护任一原生进程路径或检查句柄生命周期限制时，请阅读本页。

## 目录

- [行为](#behavior)
- [头文件验证](#header-verification)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="behavior"></a>
## 行为

- **唯一可复用 ABI owner** — `abi.ts` 拥有沙箱绑定的 Win32 常量与 x64 布局值；普通进程的 Rust 绑定使用 `windows-sys` 类型。`ffi.ts` 懒加载 `kernel32.dll` 与 `advapi32.dll`，核验 `STARTUPINFOW` 和 `PROCESS_INFORMATION`，提供带类型的操作与错误格式化，并让沙箱策略通过同一组已加载库绑定剩余 API。受检调用失败时抛出 `Win32Error`，它是 code 为 `WIN32_ERROR` 的 `HarnessError`，`api` 与 `win32Code` 字段标明失败的调用；拥有该操作的调用方再把它包装为自己的带 code 错误，并以 `Win32Error` 作为 `cause`。
- **restricted-token 创建** — `RestrictedProcessSpawnOptions` 要求沙箱的 primary token，并使用 `CreateProcessAsUserW`。pipe 与 inherited-stdio 路径共用命令行引号处理、cwd、restricted-token null 环境策略、返回值检查与句柄清理。
- **管道进程原语** — `spawnPipedProcess()` 创建匿名 stdin/stdout/stderr 管道，立即关闭 stdin，并返回两个读取端；调用方负责等待进程与排空管道。每个已解码的管道端点和子进程句柄都会在已知后立即登记。子进程创建后的操作失败会先恢复仍然打开的父进程继承标志，再尝试终止已知子进程，最后独立关闭所有仍由本次操作持有的句柄；某项关闭或临时内存释放失败不会阻断其他清理，也不会覆盖更早的操作错误。只有父进程管道端点与线程句柄均成功关闭，且两个临时结构体分配均成功释放后，才把进程句柄和 stdout/stderr 读取端转交给调用方。CreatePipe 成功但输出为空时按无效结果处理，不读取陈旧的 last-error。原生解码失败后仍未知的输出不会被猜测。
- **继承 stdio 的 Job 原语** — `spawnInheritedJobProcess()` 使用共享 Koffi 绑定创建 kill-on-close Job，启用调用方标准句柄的继承，并以挂起状态创建受限子进程。释放临时记录和恢复继承标志后，才分配 Job 并恢复线程。准备失败会中止句柄转交；清理独立尝试终止已知子进程，并关闭持有的子进程和 Job 句柄。调用方令牌与标准句柄始终是借用关系。清理失败不能证明子进程已退出或句柄已释放；不会猜测尚未解码的输出。
- **ordinary Job runner 原语** — `CurrentTokenProcessSpawnOptions` 要求已解析的 `applicationName`、完整 target 环境，以及三个专用于 target stdin、stdout 与 stderr 的 runner CRT 描述符。`spawnNativeWindowsJob()` 创建的 Rust owner 通过 Node 导出的 `uv_get_osfhandle()` 把这些描述符映射为 OS 句柄，拒绝无效结果，临时把句柄设为可继承，并通过 `STARTF_USESTDHANDLES` 传入。它使用 `CREATE_UNICODE_ENVIRONMENT` 传入排序后的 UTF-16LE 环境块，再以 suspended 状态通过 `CreateProcessW` 创建 target、把它分配给 unnamed kill-on-close Job，并只在分配后恢复。原始命令行 argv 项保持不变，runner 也可以关闭自己的 carrier 描述符，而不触碰 Node 自身的标准流。初始 ResumeThread 调用必须返回恰好为 1 的先前挂起计数；返回 0 或更大的其他计数都会中止句柄转交并触发 suspended 子进程回滚，避免返回一个可能仍处于挂起状态的子进程。
- **无效的原生进程信息** — `CreateProcessW` 成功但进程句柄为 NULL 时，runner 接管可能返回的线程句柄后拒绝启动；无法确认子进程是否退出。进程句柄非 NULL、线程句柄为 NULL 时，runner 先将子进程分配给 kill-on-close Job，再尝试有界回滚，始终不恢复执行。这些错误不读取陈旧的 last-error。
- **有界原生启动回滚** — Rust 普通 runner 检查 `TerminateProcess`，再以最多 5 秒等待挂起进程变为有信号状态。只有等待独立确认退出时，终止失败才可忽略。等待失败或超时仍表示退出未确认，清理诊断会附加到原始 Win32 错误，保留 API 名称与错误码，且不会返回成功 owner。继承标志恢复会尝试每个句柄，只保留失败项供 Drop 尽力重试。RAII 在等待无法确认退出后仍会关闭持有句柄。
- **原生 Job 配额** — `WindowsJobLimits` 可选设置活动进程数、总提交内存字节数与 CPU 硬上限（`cpuRate` 范围 1–10,000）。TypeScript 配置和 IPC 验证正安全整数；原生边界在创建目标前重复验证。`SetInformationJobObject` 在恢复执行前应用限制，系统拒绝限制则中止启动。关闭即终止标志保留，不增加 breakaway 权限。私有终端 relay 使用同一原语，shell 启动时继承 Job。
- **普通进程结算操作** — `NativeWindowsJob.pollProcessExit()` 单独读取直接进程退出状态；`isJobEmpty()` 查询整个 Job 的活动进程数。Rust owner 独占原生句柄，不向 JavaScript 暴露指针；显式关闭、Rust 析构和 runner 退出均可释放剩余句柄。
- **显式结算归属** — `waitForProcessExit()` 等待并关闭沙箱 process 句柄；ordinary runner 的 process polling、Job accounting 与 checked Job termination/closure 是独立操作。`drainPipe()` 在排空期间复用一个 native count slot，释放该分配并关闭管道读取句柄。两者都会独立尝试释放临时记录和关闭句柄，检查 `CloseHandle` 的 BOOL 返回值，并在清理失败时保留更早的等待/读取错误。每个调用方拥有自己的 result 组合与返回句柄。

进程创建在目标代码运行前设置 `STARTF_USESHOWWINDOW` 和 `SW_HIDE`。它保留控制台继承，不添加可能导致受限令牌下 DLL 初始化失败的 `CREATE_NO_WINDOW` 或 `CREATE_NEW_CONSOLE`。已有的父进程控制台窗口不会被隐藏。

Windows ACL 沙箱在这些原语上增加 SID、DACL、grant、workspace 与公共 child 策略。

- **继承控制描述符**——Job 创建接受可选的 fd-7 管道。`STARTUPINFO.cbReserved2/lpReserved2` 携带八槽 CRT 描述符表，其中包含标准句柄、关闭的槽 3–6，以及槽 7 的控制管道。该表在 CreateProcess 调用期间保持分配；成功和失败时，清理都会尝试恢复每个已成功启用继承的句柄，即使其他恢复操作抛错也继续尝试。在 Node 启动前初始化该槽可避免覆盖 Node 已分配的描述符。

<a id="header-verification"></a>
## 头文件验证

process、stdio 与 Job 的常量以及选定结构体的大小和偏移由 [`verify/abi-probe.cpp`](verify/abi-probe.cpp) 对照 MinGW Windows 头文件检查：

```sh
g++ -std=c++20 -municode -O2 -o abi-probe.exe verify/abi-probe.cpp && ./abi-probe.exe
```

Koffi 的 `STARTUPINFOW` 与 `PROCESS_INFORMATION` 定义还会在模块加载时断言各自的 64 位大小。该探针还固定指针与句柄宽度、Unicode 环境标志，以及用于判断完全停稳的基础 Job accounting record 大小与 `ActiveProcesses` 偏移；其余已记录偏移和常量也由该探针提供证据。

<a id="model-experience"></a>
## 模型体验

### 进程原语

#### 模型看到什么

没有直接内容。本包向沙箱与 ordinary runner 提供 `Win32ProcessBindings`、`NativeWindowsJob` 与进程原语；两者拥有全部模型可见工具、输出与诊断，本包不贡献提示词或工具 schema。

#### Token 影响

没有直接影响。消费方决定进程输出是否进入工具结果或后续模型请求。

#### KV Cache 影响

本包不贡献稳定请求前缀，因此不会使模型 KV Cache 失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Windows 原生 owner** — `pnpm --filter @deepseek-ai/dsh-win32-process build:native` 需要 Rust 与 Windows MSVC 工具链。打包使用锁定的 crate 并静态链接 CRT，验证目标 PE 的 Node-API 导出，并在 `native/prebuilds/win32-<arch>/dsh_windows_job.node` 旁记录 SHA-256。清单通过 `dsh.native` 声明此文件，安装过程不编译，也不要求为此插件单独安装 VC 运行库。原生文件缺失或不兼容时调用失败，不切换到 Koffi；构建通过对应的 MSVC 目标支持 x64 与 ARM64。编译中间文件放在包外的临时目录；显式设置的 `CARGO_TARGET_DIR` 也必须指向包外缓存。
- **npm 发布内容** — [Windows 产物工作流](../../../.github/workflows/windows-process-native.yml) 构建 x64 与 ARM64 二进制，并在各自匹配的 Windows 宿主上加载后上传。两条 npm 发布工作流在打包前下载这些产物。`release:pack` 使用原生验证器检查实际 tarball 中的二进制与完整性清单，拒绝缺失或不兼容的文件。本地发布打包也需要两种架构；非 Windows 宿主的源码构建不会提供这些产物。Desktop 暂存流程在最终运行时内部构建并验证所选原生目标，不生成 npm 发布顺序记录。
- **仅在 Windows 原生加载** — 导入通用类型可跨平台进行，但解析绑定表会加载 Windows DLL，并在其他宿主失败。跨平台测试注入绑定表，不加载原生 API。
- **没有公共进程服务** — 本包刻意不把原语包装成 Cordis 或 Node 流。消费方必须拥有自己的策略、异步调度、输出上限、取消与最终句柄关闭。
- **restricted-token null 环境** — `CreateProcessAsUserW` 沙箱原语传入 null 环境块，并先通过 `SetEnvironmentVariableW` 建立改动，因为经 Koffi 传入显式环境块会以 `ERROR_INVALID_PARAMETER` 失败。ordinary `CreateProcessW` runner 则要求完整 target 环境，并传入排序、双 NUL 结尾的 UTF-16LE 块，其中包括 `=X:` 驱动器条目，而不修改自身环境。
- **没有 standalone process API** — 本包只暴露当前沙箱与 ordinary-runner 消费方所需的操作，不拥有 Node 流、公共句柄、输出策略、取消或 durable state。
- **创建到分配之间的中断** — 目标以 suspended 状态启动，不能在 Job 分配前执行，但 runner 若在进程创建到分配之间的极窄区间被外力终止，可能留下 suspended target。本包不声明原子 Job 附加保证。
- **未知的进程信息输出** — 若原生创建调用在输出尚未解码时抛错，或创建成功后首次解码 `PROCESS_INFORMATION` 就抛错，回滚只能尝试释放已知临时内存和 Job。它不会重试解码或猜测隐藏的进程、线程句柄，因此尚未分配到 Job 的挂起子进程可能残留。清理失败也会使释放或终止结果无法确认。
- **header 证据限定架构** — 已提交的 ABI probe 与布局常量覆盖仓库当前 64 位 Windows 目标。支持新的指针宽度或不兼容 Windows ABI 前，必须先更新 probe。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
