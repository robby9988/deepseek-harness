---
description: "`ctx.fs` 的宿主文件系统后端：面向选择或排查本地文件访问的部署方与维护者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-local

[English](README.md) | 中文

## 概述

使用 `dsh-fs-local` 可在宿主上读取、列出、监听、写入、编辑、打补丁、删除和移动文件。相对路径使用可配置的基准目录；绝对路径和父目录遍历不受限制。别名共享身份。可选防护拒绝陈旧版本，文本发布保留权限。按需启用的检查点保留有界原始内容，供显式恢复使用。移动分别报告目标发布与源删除。需要约束变更时使用 `fs-sandbox`。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当组合需要由真实宿主文件系统支撑的 `ctx.fs`、且可以接受进程本地实现时，挂载此后端。常用路径是显式的：加载后端、给出基准目录，然后面向模型的工具（`dsh-tool-fs`）或你自己的插件即可读取、写入和编辑文件。

### 何时选择

在单个进程中进行普通宿主文件访问时，请选择 `fs-local`。会话的写入与编辑必须限制在工作区与临时根目录内时，选择 [`fs-sandbox`](../fs-sandbox/README.zh.md)——它扩展此后端，只增加模式围栏。`config.cwd` 只是解析默认值，不是约束边界：绝对路径与 `..` 都可以逃逸它。

### 最小配置

用一个基础目录加载后端；相对路径基于它解析，绝对路径则忽略它。请求路径为 `~` 或以 `~/`（Windows 上也包括 `~\`）开头时，从宿主用户主目录开始；`~user`、后续的 `~` 段与目录项名称保持字面含义。相对基础目录以提供方进程工作目录为起点，展示路径始终保持绝对路径。在 POSIX 上，解析先遵循文件系统语义，再进行词法规范化：`symlink/..` 到达链接目标的父目录，即使最终文件尚不存在也如此。目录列表中的子项展示路径保留同样的物理遍历语义。Windows 保留原生的驱动器相对路径规范化行为。

```yaml
- name: '@deepseek-ai/dsh-fs-local'
  config:
    cwd: /absolute/path/to/workspace
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `cwd` | `process.cwd()` | 相对路径的基准目录 |
| `diffBasisMaxBytes` | `10 MiB` | 每次覆写 diff 一侧的 UTF-8 字节上限；更大的覆写返回 `before: null` |
| `checkpoints.enabled` | `false` | 要求带所有者的捕获作用域，并保留恢复历史 |
| `checkpoints.maxFileBytes` | `16 MiB` | 无法块克隆时，单文件原始字节数上限 |
| `checkpoints.maxTotalBytes` | `64 MiB` | 一个检查点内原始逻辑字节数总上限，包括克隆文件 |
| `checkpoints.maxFiles` | `64` | 一个检查点内不同路径数上限 |
| `checkpoints.maxCheckpoints` | `8` | 此提供方所有所有者共享的检查点保留数量上限 |
| `checkpoints.ttlMs` | `1800000` | 保留时长；访问历史或开始新捕获时移除过期记录 |
| `readCache` | `false` | 在调用之间保留经过验证的小型 `readText` 结果 |
| `readCacheMaxBytes` | `64 MiB` | 保留文本预算，每个 UTF-16 码元按两字节计费 |
| `readCacheMaxFileBytes` | `2 MiB` | 可保留文本的原始文件大小上限 |
| `readCacheMaxEntries` | `1024` | 保留文件数量，包括空文件 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-fs-local)完整列出了所有受支持字段及其 JSDoc。

### 你能做什么

完整或流式读取普通 UTF-8 文件、读取有界字节，并列出一层目录。写入、字面量编辑、补丁和删除按目标串行化。移动按字典序锁定两端。`patchText` 在调用 `applyHunks` 前检查版本；`deleteFile` 只删除普通文件。源缺失使用 `FS_STALE_VERSION`，hunk 不匹配使用 `FS_PATCH_MISMATCH`，移动两端相同使用 `FS_SAME_TARGET`。

补丁与移动的文本在内存中规范化为 LF，写回时还原源文件的行尾风格；结果文本使用 LF。删除基线和被覆盖目标的基线遵循 `diffBasisMaxBytes`。移动在暂存目标前检查取消，随后完成两个效果；源删除失败返回已发布目标及 `sourceDeleted: false`。原子写入失败时，目录或临时目录创建被拒绝映射为 `FS_PERMISSION_DENIED`，其他 Node I/O 错误映射为 `FS_IO_ERROR`。解析、元数据、读取与目录列表失败经由 `dsh-fs` 的 `fsErrorFromErrno` 分类，因此每个 errno 都变为 `FsError` 错误码；不带 errno 码的抛出值属于缺陷，原样传播。

读取、列出与变更操作的失败是携带稳定错误码的类型化 `FsError`——`FS_NOT_FOUND`、`FS_NOT_TEXT`（二进制内容）、`FS_STALE_VERSION`（自观察以来已变化）、`FS_EDIT_NOT_FOUND` 或 `FS_AMBIGUOUS_EDIT`（无唯一字面量匹配）等——因此调用方依据错误码分支，绝不解析消息文本。编辑遇到缺失目标时，无论是否提供版本防护，都报告 `FS_STALE_VERSION`。

Chokidar 通过 OS 事件观察单个文件或目录的直接子项，不使用轮询或递归监听。文件使用筛选到目标的父目录监听，因此就绪时也能接收起初缺失文件的创建事件。父目录保持存在时，文件监听覆盖原地写入、原子替换、删除和同路径重建。

<a id="optional-file-recovery"></a>
### 可选文件恢复

在提供方上启用 `checkpoints.enabled`，并在 `dsh-tool-fs` 上启用 `checkpoints`，即可提供 `file_history`。使用随附 profile 时，修改现有 `fs-sandbox` 与 `tool-fs` 条目；`fs-sandbox` 继承这些上限，并在恢复前重新检查当前写入权限。禁用检查点时，现有组合的行为保持不变。启用后，经此提供方执行的每次变更都要求处于有效的 `captureChanges(owner, action)` 作用域；未捕获的写入以 `FS_CHECKPOINT_REQUIRED` 拒绝。

目前自动捕获的消费方是 `dsh-tool-fs` 的 `write`、`edit` 与 `apply_patch`。其他直接调用 `ctx.fs` 的消费方，包括 `tool-str-replace-editor`、SSH 辅助进程与实验性连接器，必须先用 `captureChanges` 包裹变更，再在其提供方上启用检查点。否则其原有写入会以 `FS_CHECKPOINT_REQUIRED` 拒绝；更换提供方不会自动适配这些消费方。

插件调用方将稳定的所有者对象（通常是当前 Agent）传给 `captureChanges`。回调返回值保留在 `value` 中；发生变更的操作组还会返回检查点摘要。提供方在变更锁内为 `writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile` 以及 `moveFile` 两端捕获原始字节或原先缺失的状态。同一路径的多次变更只保留首次原始状态。同一所有者的嵌套捕获加入外层操作组。整个捕获与此提供方的其他捕获串行执行，包括不同所有者的捕获。

`listCheckpoints(owner)` 只返回该所有者的保留记录。回调修改文件后失败时，原错误仍会传播，已完成的变更保留在历史中。`rollbackCheckpoint(owner, id, signal, sandboxPolicy)` 先检查所有记录的变更后版本与备份；任何冲突都会在开始恢复前拒绝。随后逐文件恢复原始字节与权限，或移除新建文件。完整恢复后消费该记录。恢复开始后失败或取消时，返回 `status: partial`、`restoredPaths` 与失败路径；剩余条目继续保留，可稍后重试。多文件恢复按顺序执行，不是原子事务。

在支持的 Windows ReFS 卷上，提供方尝试把原文件块克隆到其旁边的私有目录，使源与备份位于同一卷。不支持的文件系统使用有界字节复制。复制超过 `maxFileBytes`、操作组超过总字节数或路径数上限、或者备份失败时，会在受影响的变更写入前拒绝。克隆 I/O 失败直接传播，不会静默转为复制。这些上限约束原始逻辑字节数，不等于物理磁盘占用，也不承诺固定延迟或零空间开销。

### 复用小型文本读取

设置 `readCache: true` 可复用未修改的小文件的已解码文本。每次查找仍以读取模式打开文件并检查其描述符元数据，因此缓存结果不会绕过当前 OS 读取授权。设备、inode、大小、修改时间或变更时间发生变化时，条目失效。符合限制的未命中结果只有在读取前后已打开文件保持稳定时，才进入按最近最少使用顺序淘汰的缓存。该设置只改变 `readText`；流式读取、字节读取、编辑与 diff 基线保留既有内容获取路径。

缓存归提供方所有。变更操作在执行前后使目标失效，包括移动的两个路径，并阻止重叠读取重新填入旧条目。释放提供方会清除保留文本并禁止后续写入缓存。字节预算覆盖文本的保守计费；路径、条目对象与 map 开销另由条目数量限制。这些是保留上限，不限制调用方整文件读取或返回字符串的大小。设置 `readCache: false` 可恢复无缓存读取。

-----

<a id="optional-ntfs-companion-metadata"></a>

## 可选 NTFS 伴生元数据

设置 `metadataEnabled: true` 后在 Windows 上启用伴生记录。默认 `metadataMaxBytes: 65536` 限制完整 UTF-8 记录，`metadataMaxFileBytes: 16777216` 限制每次操作计算哈希的主文件大小，`metadataMaxStreams: 128` 限制数据流枚举。上限必须为正安全整数。消费工具还要求在 `tool-fs` 上设置 `metadata: true`；不支持的宿主不注册工具。非 NTFS 目标返回 `FS_METADATA_UNAVAILABLE`。

提供方通过 Koffi 调用与句柄绑定的 `BackupRead`/`BackupWrite`，只写 `:deepseek-harness.metadata:$DATA`。它以不共享写入和删除的模式打开现有主文件，拒绝重解析点与非普通文件，核对句柄身份、版本和 NTFS 能力，绝不创建缺失主文件。读取摘要前以 SHA-256 检测主内容变化，过期记录不返回旧描述。清空会用有界空记录替换该数据流。主内容及 `Zone.Identifier` 等无关数据流保持不变，所有路径均尝试释放原生备份上下文并关闭句柄。

该可选缓存不提供多流事务，也不属于文档字节检查点。不兼容的文件共享模式会安全失败。跨文件系统复制或替换文件可能丢弃数据流，应用必须容忍元数据缺失。固定数据流不是秘密存储。`tests/metadata-native.spec.ts` 在 Windows NTFS 临时目录验证原生往返，其他平台显式跳过。

<a id="understand-the-implementation"></a>

## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释本地后端背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

后端建立在三个想法之上：

- **Realpath 身份。** `targetKey` 是文件的 `realpath`，因此经符号链接到达同一文件的两个输入路径共享一个身份，写入落在链接目标上，同时保留链接。
- **原子发布。** 写入先写入目标旁私有暂存目录内的独占临时文件，执行 fsync 后发布；现有文件的 mode 会保留，Windows 上的 DACL 在替换后也会保留。
- **单一变更临界区。** 每目标 FIFO 锁串行化读取→防护→写入窗口，并发写入与编辑因此被确定性排序——一方胜出，其余操作看到新版本后因版本陈旧而被拒绝。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 服务接线：`LocalFileSystem`、`Config`、每目标变更锁 |
| [`src/fsio.ts`](src/fsio.ts) | 不依赖 Cordis 的原始 I/O：探测、读取、原子写入、字面量编辑、行尾处理 |
| [`src/read-cache.ts`](src/read-cache.ts) | 实例所属的文本保留、淘汰与准入代次 |
| [`src/win32.ts`](src/win32.ts) | 原子替换的 Windows 专属 DACL 保留 |
| [`src/checkpoints.ts`](src/checkpoints.ts) | 按所有者捕获、保留上限、冲突检查与顺序恢复 |
| [`src/refs-clone.ts`](src/refs-clone.ts) | 延迟加载的 Win32 块克隆后端与不支持文件系统的回退决策 |
| [`src/refs-security.ts`](src/refs-security.ts) | 通过具有 `READ_CONTROL` 权限的文件句柄捕获 Windows 检查点 DACL，应用时还需 `WRITE_DAC` |

### 写入路径

每次写入先探测目标、执行可选防护（`createIfAbsent` 或 `replaceIfVersion`）、在两侧都足够小时捕获有界的 `before` diff 基础、把新内容暂存到目标旁、fsync，然后原子发布。带防护的创建使用绝不替换并发创建者的硬链接发布，并以 `FS_NOT_OBSERVED` 拒绝它。

### 编辑路径

每次编辑先探测、在字面量匹配前校验版本防护（陈旧编辑因此报告 `FS_STALE_VERSION`，绝不会给出误导性的无匹配）、读取文件、以 LF 规范化执行字面量替换、恢复文件主要的行尾风格，然后重新发布——全部在每目标锁内完成。

### 归属与不变式

原始 I/O 不依赖 Cordis，在 `src/fsio.ts` 中独立单元测试；`src/index.ts` 保持为轻量接线。`config.cwd` 只是解析默认值——约束是 `fs-sandbox` 或 `tools/execute` 权限插件的工作。取消是尽力而为的 `AbortSignal`，在每次异步探测前后检查。对于监听，signal 取消初始化；就绪后，调用方必须等待返回的关闭函数完成。

可选文本保留使用既有高精度版本 token，其元数据来自读取字节时使用的同一个已打开描述符。缓存保存不可变的已解码字符串，不保存调用方所属的字节数组。[读取缓存决策](../../../.agents/notes/implemented/architecture/2026-12-06-local-text-read-cache.zh.md)解释权限检查、变更顺序与新鲜度限制。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从约定逐步进入相邻的后端、工具与策略。

- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md)——穷尽式提供方约定、策略事件与错误分类体系。
- [dsh-fs](../fs/README.zh.md)——本后端实现的 `ctx.fs` 约定。
- [fs-sandbox](../fs-sandbox/README.zh.md)——扩展本后端的沙箱强制后端。
- [tool-fs](../tool-fs/README.zh.md)——消费 `ctx.fs` 的面向模型工具。
- [fs-observation-policy](../fs-observation-policy/README.zh.md)——通过 `fs/*` 事件防护变更的策略插件。
- [Windows DACL 保留笔记](../../../.agents/notes/archived/bug-fix/2026-07-19-windows-atomic-write-dacl-preservation.md)——原子替换为何复制目标的访问策略。

-----

<a id="model-experience"></a>
## 模型体验

通过 `dsh-tool-fs` 间接产生影响；该消费方把本提供方带行窗口的 UTF-8 内容、变更确认与提供方消息原文渲染为有保留上限的结果，而版本、原子写入机制与目录元数据仍属内部细节。

#### KV Cache 影响

不会直接使缓存失效；具名消费方负责请求前缀的任何变化。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明本地后端何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是通用文件系统对比或任务积压。

- **`config.cwd` 不是沙箱**：它是解析默认值，而非约束；绝对路径和 `..` 可以逃逸。请使用更严格的 `ctx.fs` 后端或 `tools/execute` waterfall（瀑布式事件）上的权限插件实施约束。
- **Linux 父目录重建**：父目录删除并重建后的监听恢复仍延期；父目录保持存在时，同路径文件重建仍受支持。
- **版本 token 依赖文件系统元数据**：它们组合设备、inode、大小、纳秒级 mtime 与纳秒级 ctime；如果存储层在重写时无法更新其中任何一项事实，仍可能绕过陈旧防护。
- **文本缓存以元数据判断新鲜度**：它仍执行 open/stat/close I/O，无法与并发外部写入或保留全部版本字段的重写实现快照隔离。已解码文本保留在提供方进程内，直到淘汰或资源释放；不涉及 watcher、TTL、跨提供方共享或持久化。
- **`editText` 会把整个文件及编辑后的副本保存在内存中**：只有读取路径支持流式处理。
- **低于上限的覆写仍会缓冲上下文基础**：`writeText` 除调用方持有的替换内容外，最多还会保留略低于 `config.diffBasisMaxBytes` 的旧文本；该上限不限制返回的 `after` 值，也不限制整文件展示回退。
- **二进制检测不对称**：读取只对前 8192 字节执行 NUL 采样，编辑则扫描整个 buffer，因此 NUL 出现在后部的文件可以读取，但编辑会被拒绝。
- **每目标变更锁仅限进程内**：即使跨进程，带防护的创建仍采用原子且不替换的发布方式；但只有当可选版本防护观察到元数据变化时，系统才能发现其他进程中的替换写入方，且绝不会将其串行化。
- **带防护的创建要求支持硬链接**：拒绝硬链接发布的文件系统或挂载点无法支持 `createIfAbsent`；后端会使目标保持缺失状态并报告 `FS_IO_ERROR`。
- **提交后清理采用尽力而为语义**：如果移除仅所有者可访问的暂存目录失败，成功发布仍视为成功，并留下私有残留供运维人员后续清理。
- **检查点只在提供方存活期间有效**：历史存放于内存，访问时清理过期记录，销毁时移除。它不提供崩溃恢复或持久备份。Shell 命令与外部应用不在捕获范围内。
- **恢复范围有明确限制**：保留普通文件的原始字节、缺失状态、mode 与 Windows DACL；不恢复目录树、时间戳、所有权、扩展属性、备用数据流或已打开应用的内部状态。外部并发写入仍可能在最终文件系统操作处产生竞态；元数据检查不提供 OS 级事务。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
