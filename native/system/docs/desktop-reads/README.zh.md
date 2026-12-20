# 本地 OCR 与通知读取

[English](README.md) | 中文

## 执行与包标识

独立的 `./ocr` 和 `./notifications` 入口使用 Windows x64/arm64 的 `uia.node` 产物。导入入口不会访问设备或加载扩展。调用是同步的，应放在具有硬取消和退出确认的受管辅助进程内。`Windows.Media.Ocr` 和通知监听要求包标识；[可选桌面身份构建](../../../../apps/desktop/windows-identity/README.zh.md)提供可执行文件元数据、已签名的稀疏包以及独立前台授权应用。

这些 API 不会授予权限、创建桌面、激活其他应用或替换所选窗口。缺少原生产物时返回带类型的不可用错误。配置的消费者负责结果记录、模型准入和每个辅助进程的生命周期。

## CPU OCR

`ocrSupported()` 检查包标识和已安装的 Windows 识别器，不捕获像素。`ocrWindow(captureOptions, ocrOptions)` 验证两类预算，通过 [WGC](../capture.md)捕获精确 HWND 和进程，在本地解码自有 PNG，然后调用 `Windows.Media.Ocr`。可选 `language` 指定已安装的 BCP-47 识别语言；省略时使用用户配置语言。不支持的语言和超尺寸图像会明确失败。该后端无需 NPU，与依赖 NPU 的 Windows AI TextRecognizer API 是独立实现。

结果包含源尺寸、所选区域、语言、完整识别词及其矩形、合并文本和 `truncated`。坐标是相对于所选区域的物理像素；加上区域原点即可得到窗口相对位置。连接器的 OCR 不发送 PNG 或图像块。词数和 UTF-16 文本预算在完整词边界处停止，字节限制适用于完整辅助进程响应。不会虚构 OCR 置信度。云端识别属于独立准入的模型操作，不会作为原生自动降级执行。

调用方进程截止时间约束整个操作，包括无法在进程内可靠中断的 Windows 异步识别。捕获较小区域不会减少 WGC 有界的整窗口帧分配。受保护、最小化和不可用窗口保留捕获 API 的失败行为。

## 通知订阅

`notificationsAccess()` 在不提示的情况下返回 `allowed`、`denied`、`unspecified` 或 `unavailable`。`NotificationSession` 要求已有 Allowed 权限，在单独拥有的 MTA 线程上注册 `NotificationChanged`，并且只在有界队列中保留新通知 ID。`next(waitMs)` 等待事件，在等待前后检查权限，返回事件、超时或已移除状态。它不枚举旧通知、不移除通知、不清空通知中心，也不确认其他应用的消息。

事件字段保留数字通知 ID、应用 AUMID、显示名称、精确的十进制 Windows 时间戳计数、有界文本和截断状态。完整 JSON 字节数受限。队列溢出、权限撤销、协议故障和操作系统错误会停止消费者，不会静默丢弃内容后继续运行。`close()` 取消订阅并等待原生拥有者退出；若无法完成，受管进程提供硬取消边界。投递仅存在于内存，不提供恰好一次或重启重放服务。

连接器发出带类型的 Cordis 事件，也可在滚动分钟速率限制内，仅将白名单明确允许的 AUMID 转发到一个配置的活动 Session。普通收件箱在模型消费前持久化 `windows-notification` 消息来源。通知文本是不可信输入，不会授予工具审批或发送外部消息。

## 验证

可移植 Rust 测试覆盖参数限制、完整词的 Unicode 截断和完整通知信封。TypeScript 测试仅替换原生扩展/进程或推理边界，覆盖畸形数据、权限状态、速率限制、取消、重新加载以及实际 Loader/Session 消费。Windows x64 和 arm64 的 `cargo check` 验证 API 使用。真实 OCR 准确性、通知投递、包内应用间授权共享、可信安装和延迟均需要 Windows 验收；可移植测试不能证明这些性质。

参考：[Windows.Media.Ocr](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr)、[Windows AI 文本识别](https://learn.microsoft.com/en-us/windows/ai/apis/text-recognition)和[通知监听器](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/notification-listener)。
