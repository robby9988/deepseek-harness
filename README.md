<p align="center">
  <img src="assets/brand/misi-lockup-vertical.svg" alt="Misi (迷思)" width="180" />
</p>

# Misi (迷思)

English | [中文](README.zh.md)

Misi (`misi`, 迷思) is a Windows-first, plugin-native agent workbench created by Ye Zhe (叶喆), derived from the open-source [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) project under the MIT License (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

It is built on an **everything-is-a-plugin** architecture powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512), and features a Windows 11 dual-theme workbench, native multimodal voice and screen-snap workflows, declarative A2UI surfaces, and first-class Windows desktop/PowerShell tooling.

## Developer preview

Misi is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/robby9988/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm misi web
```

`pnpm run build` prepares the repository artifacts. `pnpm misi web` starts the Web UI at `http://127.0.0.1:3080` and opens it in the default browser for a local launch (pass `--no-open` to skip opening a browser). User data lives under `~/.misi` (overridable via `MISI_HOME`). See [Web UI guide](docs/user/guide/index.md).

## Brand assets

Reusable standalone vector assets live under [`assets/brand/`](assets/brand/misi-mark.svg): the full Brain-Leaf-Maze mark (`misi-mark.svg`, `misi-mark-light.svg`, `misi-mark-dark.svg`), compact 16px–28px LOD mark (`misi-mark-compact.svg`), geometric wordmark (`misi-wordmark.svg`), and vertical/horizontal lockups (`misi-lockup-vertical.svg`, `misi-lockup-horizontal.svg`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## License & Attribution

[MIT](LICENSE) — see [NOTICE](NOTICE) for upstream DeepSeek Harness attribution.

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
