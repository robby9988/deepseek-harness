---
kind: upgrade-guide
description: "The CLI command renames from dsh to misi and the default user data directory moves from ~/.dsh to ~/.misi without reading ~/.dsh."
---

# CLI renames to misi and default home moves to ~/.misi

English | [中文](guide.zh.md)

## Change

In v0.2.3-alpha.3, the shipped CLI binary in `apps/cli/package.json` was `dsh`, the Desktop terminal launcher registered `dsh` (`dsh.cmd` on Windows), and `@deepseek-ai/dsh-home-paths` resolved the default user home directory to `~/.dsh`.

The product rebrands to Misi (`迷思`). The shipped CLI binary is now `misi`, Desktop registers `misi` (`misi.cmd` on Windows) and the `misi://` protocol, and `resolveDshHome()` defaults to `~/.misi`. The primary environment override is `MISI_HOME`, with `DSH_HOME` still honored when explicitly set.

Existing users whose profiles, sessions, settings, or credentials live under `~/.dsh` start with a clean `~/.misi` home because Misi never reads or falls back to `~/.dsh` automatically. Scripts invoking `dsh` or expecting `~/.dsh` need updating.

## Migration

1. Update shell scripts and terminal invocations from `dsh` to `misi` (for example, `misi web`, `misi headless`, and `misi plugin --profile <name>`). From a source checkout, `pnpm misi <profile>` launches the CLI.
2. In Misi Desktop, open **Manage misi Command…** to install the `misi` terminal launcher and remove any obsolete `dsh` PATH entry if no longer needed.
3. Start fresh with `~/.misi`, or explicitly point `MISI_HOME` at an existing data directory if you want to reuse prior profiles and sessions. Do not expect `~/.dsh` to be auto-imported.
4. Confirm: run `misi --version` and `misi web --help`, verify the usage header prints `misi`, and confirm new settings and profiles are created under `~/.misi` (or `$MISI_HOME`).
