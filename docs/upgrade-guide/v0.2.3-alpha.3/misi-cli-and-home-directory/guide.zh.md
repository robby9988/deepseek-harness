---
kind: upgrade-guide
description: "CLI 命令由 dsh 更名为 misi，默认用户数据目录由 ~/.dsh 独立切换至 ~/.misi 且不再读取 ~/.dsh。"
---

# CLI 更名为 misi，默认主目录切换至 ~/.misi

[English](guide.md) | 中文

## 变更

在 v0.2.3-alpha.3 中，`apps/cli/package.json` 导出的 CLI 命令为 `dsh`，桌面端终端入口注册为 `dsh`（Windows 上为 `dsh.cmd`），`@deepseek-ai/dsh-home-paths` 默认将用户主目录解析为 `~/.dsh`。

产品现独立更名为迷思（Misi）。导出的 CLI 命令改为 `misi`，桌面端注册 `misi`（Windows 上为 `misi.cmd`）及 `misi://` 协议，`resolveDshHome()` 默认解析为 `~/.misi`。主环境变量覆盖为 `MISI_HOME`，显式设置 `DSH_HOME` 时仍予以兼容。

原有配置、会话、设置或凭据保存在 `~/.dsh` 的用户在升级后会以全新独立的 `~/.misi` 目录启动，迷思不会自动读取或回退到 `~/.dsh`。调用 `dsh` 或硬编码 `~/.dsh` 的脚本需相应调整。

## 迁移

1. 将终端调用与脚本中的 `dsh` 更新为 `misi`（例如 `misi web`、`misi headless` 与 `misi plugin --profile <name>`）；源码检出下使用 `pnpm misi <profile>` 启动。
2. 在迷思桌面端中打开**管理 misi 命令…**安装 `misi` 终端入口，并按需清理旧的 `dsh` PATH 项。
3. 使用全新的 `~/.misi` 启动，或在需要复用历史数据时显式设置 `MISI_HOME` 指向既有数据目录；不要依赖自动导入 `~/.dsh`。
4. 确认：运行 `misi --version` 与 `misi web --help`，确认帮助头显示 `misi`，且新的设置与 profile 创建在 `~/.misi`（或 `$MISI_HOME`）下。
