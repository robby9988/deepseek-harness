---
description: "Linux 隔离、POSIX flock、Windows UI Automation 与窗口捕获的 JavaScript 入口。"
kind: "package-library"
---
# @deepseek-ai/node-addon-system

[English](README.md) | 中文

`./landlock-run` 入口导出 Landlock 启动器路径、强制执行探测、授权参数和协议常量。独立的 `./flock` 入口导出 `tryLockExclusive(fd): Promise<void>`；导入这些入口都不会加载 addon。包不提供根导出。

锁操作异步尝试 `LOCK_EX | LOCK_NB`。在完成前保持调用方拥有的描述符打开；竞争以 `EAGAIN`/`EWOULDBLOCK` 拒绝，其他系统调用失败也会拒绝，错误携带 code、值为正数的 errno 和 `syscall: 'flock'`。原生调用准备阶段的错误也会拒绝同一个 promise。关闭指向该打开文件描述的最后一个描述符即释放锁。绑定不打开、复制、关闭或显式解锁描述符。

可选操作系统/CPU 平台包携带二进制。它们的 `~x.y.z` 依赖范围允许同一次版本内的后续补丁版本。Linux 包含 `bin/landlock-run` 和分别用于两种 libc 的 `bin/glibc/system.node` / `bin/musl/system.node`；macOS 包含 `bin/system.node`；Windows x64/arm64 包含 `bin/uia.node`。flock 绑定缺失或无法加载时，锁获取请求会被拒绝，不在安装时编译。Landlock 仍是遵循既有失败关闭协议的独立可执行文件；不支持的内核或平台探测结果为不可用。

独立的 `./uia` 入口提供由调用方持有的 `UiaSession`，执行有界 Windows 控件树读取与显式 Invoke/SetValue 操作。导入它不会加载 addon。每个会话使用一个原生 MTA 线程；`close()` 释放其元素与线程。需要进程级硬超时时，应在受管理 worker 中调用。原生产物失败不会转而操作另一个桌面。参见 [UIA 参考](../../docs/uia.md)。

独立的 `./capture` 入口提供 `captureSupported()` 和同步 `captureWindow(options)`，针对显式指定的窗口及可选像素区域执行捕获。导入它不会加载 addon 或创建 UIA 会话。使用受管理辅助进程提供硬截止时间，并通过图像存储完成 PNG 校验和持久化。参见[捕获参考](../../docs/capture.md)。

C 与 Rust 源码随包分发以供审计。参见工作区[架构](../../docs/architecture.md)、[支持矩阵](../../docs/support-matrix.md)和 [CLI 约定](../../docs/cli-contract.md)。

独立的 `./ocr` 入口提供对明确窗口或裁切区域的本地纯文本识别；`./notifications` 提供权限探测和由调用方拥有的有界新通知订阅。两者均要求包标识和受管进程截止时间。没有包标识时，`ocrSupported()` 返回 `false`，`notificationsAccess()` 返回 `unavailable`，两者均在激活 WinRT 前返回。导入不会加载扩展或申请权限。[桌面读取参考](../../docs/desktop-reads/README.zh.md)定义其执行与授权要求。
