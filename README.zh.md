<p align="center">
  <img src="assets/brand/misi-lockup-vertical.svg" alt="迷思 (Misi)" width="180" />
</p>

# 迷思（Misi）

[English](README.md) | 中文

迷思（`misi` / Misi）是由叶喆（Ye Zhe）打造的 Windows 优先、全插件化智能体工作台，基于 MIT 许可证开源项目 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 独立演进而来（详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）。

它构建于由 [Cordis](https://github.com/cordiverse/cordis) 驱动的**一切皆插件**架构之上（设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)），并深度融合 Windows 11 双主题工作台、原生多模态语音与截图标注工作流、声明式 A2UI 交互面及 Windows 原生桌面/PowerShell 工具链。

## 开发者预览

迷思（Misi）处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

<a id="run-from-source"></a>

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/robby9988/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm misi web
```

`pnpm run build` 会准备仓库产物。`pnpm misi web` 默认在 `http://127.0.0.1:3080` 启动 Web UI 并于本机打开默认浏览器（传入 `--no-open` 可仅运行服务器）。用户数据独立存放在 `~/.misi`（可通过 `MISI_HOME` 覆盖）。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

## 品牌资产

可复用独立矢量资产位于 [`assets/brand/`](assets/brand/misi-mark.svg)：包含完整脑叶迷宫图形标志（`misi-mark.svg`、`misi-mark-light.svg`、`misi-mark-dark.svg`）、16px–28px 小尺寸精简版（`misi-mark-compact.svg`）、几何字标（`misi-wordmark.svg`）以及竖版/横版组合标识（`misi-lockup-vertical.svg`、`misi-lockup-horizontal.svg`）。

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 许可证与致谢

[MIT](LICENSE) — 上游 DeepSeek Harness 版权致谢见 [NOTICE](NOTICE)。

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
