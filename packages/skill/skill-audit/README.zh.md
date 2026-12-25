---
description: "面向 DSH skill 安装器的确定性静态安全审计、版本 2 skill 树哈希与 skills-lock.json 版本 2 编解码。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-audit

[English](README.md) | 中文

## 概述

在 skill 被安装之前对其进行零网络安全检查：版本 2 skill 树哈希、`skills-lock.json` 版本 2 编解码，以及静态审计，报告被阻止的二进制、配套脚本、下载并执行链、Windows 凭据与持久化探测，以及提示注入。所有函数都是确定性的：相同的文件产生相同的摘要、锁文件文本和报告。

## 目录

- [使用本包](#use-this-package)
- [API](#api)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

本包是库，不是服务或插件：没有 `ctx`、没有注册、没有状态，也没有网络 I/O。

**哈希。** `computeSkillTreeHash(files)` 计算内存中目录树的摘要，`computeSkillFolderHash(dir)` 通过 `readSkillDirectory(dir)` 计算磁盘目录的摘要。每个文件按路径的 UTF-8 字节顺序，依次把归一化路径、一个 NUL 字节、十进制字节长度、一个 NUL 字节和内容送入同一条 SHA-256 流。文本内容按 `\n` 换行参与哈希；含 NUL 字节的内容原样参与哈希。根目录的 `metadata.json` 以及 `.git`、`__pycache__`、`__pypackages__` 目录不参与。`computeSkillFileHash(content, path = 'SKILL.md')` 计算单个文件在指定路径下的摘要。

目录读取只在符号链接解析到 skill 目录内部、不进入 `.git`、且不会重新进入已包含的目录时跟随它；其他符号链接一律以 `SKILL_AUDIT_SYMLINK_ESCAPE` 失败。

**锁文件。** `parseSkillsLock(raw)` 只接受版本 2，并要求每个条目具备 `source`、`sourceType` 和 `computedHash`；带类型的可选字段会被校验，格式未定义的字段会被丢弃。`stringifySkillsLock(lock)` 写出规范文件：所有对象键排序、两空格缩进、一个结尾换行。

**审计。** `auditSkillTree(files)` 和 `auditSkillDirectory(dir)` 返回一份 `SkillAuditReport`。其 `digest` 覆盖路径安全的文件，`findings` 按文件路径再按行号排序，行号 `0` 表示针对路径或整个文件的发现。

| 规则 | 严重度 | 报告对象 |
|---|---|---|
| `path-traversal` | `blocked` | 绝对路径，或含盘符、NUL 字节、空段、`..` 段的路径。 |
| `reserved-windows-name` | `blocked` | 命名 Windows 设备（如 `CON` 或 `LPT1`）的路径段。 |
| `blocked-binary` | `blocked` | 可执行扩展名，或 PE、ELF、Mach-O 文件头。 |
| `companion-script` | `warn` | `.sh`、`.ps1`、`.py` 等脚本扩展名。 |
| `download-and-execute` | `high` | 管道到 shell 或解释器的下载与解码。 |
| `windows-sensitive-probe` | `high` | 浏览器凭据存储、SSH 与 GnuPG 密钥、钱包、`cmdkey` 以及 Run 键持久化。 |
| `bidi-trojan-source` | `high` | Unicode 双向控制字符。 |
| `zero-width-obfuscation` | `warn` | 一行内三个及以上零宽字符。 |
| `hidden-html-comment` | `warn` | 500 个字符及以上的 HTML 注释。 |
| `prompt-override` | `high` | 要求忽略指令、绕过审批、关闭沙箱或不经询问直接行动的指令。 |

`riskLevel` 是所有发现中的最高严重度，`blocked` 仅在存在 `blocked` 发现时为真，`requiresConfirmation` 在没有阻止项且风险为 `warn` 或 `high` 时为真。`isBlockedSkillHost(url, blockedHosts = DEFAULT_BLOCKED_SKILL_HOSTS)` 回答安装器在下载前执行的主机检查。

-----

<a id="api"></a>
## API

```ts
import {
  DEFAULT_BLOCKED_SKILL_HOSTS,
  SkillAuditError,
  auditSkillDirectory,
  auditSkillTree,
  computeSkillFileHash,
  computeSkillFolderHash,
  computeSkillTreeHash,
  detectSkillPackGuides,
  isBinaryBytes,
  isBlockedSkillHost,
  isWindowsReservedDeviceName,
  normalizeSkillRelativePath,
  parseSkillsLock,
  readSkillDirectory,
  stringifySkillsLock,
} from '@deepseek-ai/dsh-skill-audit'
```

| 导出 | 作用 |
|---|---|
| `normalizeSkillRelativePath(path)` | 使用 `/` 分隔符的安全相对路径；不安全时抛出 `SkillAuditError`。 |
| `isWindowsReservedDeviceName(segment)` | 某个路径段是否命名 Windows 设备。 |
| `isBinaryBytes(bytes)` | 内容是否含 NUL 字节。 |
| `computeSkillTreeHash(files)` | 内存中目录树的版本 2 摘要。 |
| `computeSkillFileHash(content, path?)` | 单个文件的版本 2 摘要。 |
| `readSkillDirectory(dir)` | 目录中参与哈希的文件，按相对路径索引。 |
| `computeSkillFolderHash(dir)` | 目录的版本 2 摘要。 |
| `detectSkillPackGuides(paths)` | 归一化、去重并排序后的 `guides/<...>.md` 路径，排除 `SKILL.md` 与不安全路径。 |
| `parseSkillsLock(raw)` | 通过校验的 `SkillsLockFile`；格式错误时抛出 `SkillAuditError`。 |
| `stringifySkillsLock(lock)` | 规范的 `skills-lock.json` 文本。 |
| `auditSkillTree(files)` | 内存中目录树的 `SkillAuditReport`。 |
| `auditSkillDirectory(dir)` | 目录的 `SkillAuditReport`。 |
| `isBlockedSkillHost(url, blockedHosts?)` | URL 的主机是否被拒绝。 |
| `DEFAULT_BLOCKED_SKILL_HOSTS` | 被拒绝的主机，`['surge.sh']`。 |
| `SkillAuditError` | 携带 `SKILL_AUDIT_INVALID_LOCK`、`SKILL_AUDIT_INVALID_PATH` 或 `SKILL_AUDIT_SYMLINK_ESCAPE` 的失败。 |
| `SkillLockEntry`、`SkillsLockFile`、`SkillLockSourceType`、`SkillAuditFinding`、`SkillAuditReport`、`SkillAuditRiskLevel`、`SkillAuditSeverity`、`SkillTreeInput` | 记录类型。 |

<a id="model-experience"></a>
## 模型体验

无，因为本包只计算哈希、读写锁文件并审计 skill 文件；模型可见文本由调用方拥有。

#### KV Cache 影响

这里没有任何内容进入请求前缀，因此不影响提供方缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **关键词规则是启发式的**——`phantom`、`edge` 以及 emoji 序列中的零宽字符都可能触发发现；预期处理方式是 `requiresConfirmation`。
- **没有大小上限**——调用方限制目录树大小；每条摘录上限为 200 个字符，发现数量没有上限。
- **不安全路径不参与哈希**——路径发现会被报告，该文件不计入 `digest`。
- **未声明的锁文件字段会被丢弃**——解析后再写出会丢失本格式未定义的字段。
- **上游一致性未经验证**——摘要遵循文档记载的 `vercel-labs/skills` v1.12.2 算法，仓库中没有上游样例。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
