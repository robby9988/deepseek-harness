---
description: "Build self-contained Desktop installers for manual installation, with explicit versions, runtime validation, and optional local signing."
---

# Desktop packaging

English | [中文](README.zh.md)

## Windows x64 standalone build

Run from a Windows x64 checkout with the repository's pinned Node and pnpm toolchain:

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/desktop run package:win:x64:unsigned --standalone
```

This mode uses the fork identity `io.github.robby9988.deepseek-harness.standalone`, the product name **DeepSeek Harness Robby9988**, and an unsigned installer. It does not read official release presets or signing credentials. The output is under `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/`.

Use `--check` for configuration and toolchain preflight, or `--dir` for an unpacked application. The retained [Windows release workflow](../../../.github/workflows/fork-windows-release.yml) builds this same distribution; [release recovery](../../../.github/workflows/fork-windows-release-recover.yml) handles its own retained artifacts. Installation is manual.

## Release versions

Without `--build-version`, the installer uses the repository product version. An explicit version must retain the validated product-version prefix; prerelease bases append `.YYYYMMDD.index`, while stable bases append `-test.YYYYMMDD.index`. Choose a new complete version for a new distributed build. The packaging command does not discover versions from remote release stores.

```sh
pnpm --dir apps/desktop run package:win:x64:unsigned --standalone --build-version <version>
```

The selected version reaches the installer filename and installed application. Repository manifests remain unchanged. The package manifest records `dshBuildCommit` and `dshBuildDirty`, and a completed signed installer run without `--skip-notarization` writes `build-info-<target>.json` with its target, version, Git commit, and whether the checkout has uncommitted changes. Runtime verification still checks the bundled product version and inventory before packaging.

## Local platform configuration

Local signed Windows packaging reads `.env.windows`; local signed macOS packaging reads `.env.macos`. Copy the corresponding `.example` file in `apps/desktop` and supply only the local application, signing, registry, and performance settings. These files are excluded from packaged artifacts. Credential paths are resolved relative to the file that declares them, and values are not shell-expanded.

Existing machine presets can still supply local settings through `DSH_PACKAGING_CONFIG_DIR` and `DSH_PACKAGING_PRESET`. Public preset files accept application, registry, cache, and concurrency settings; signing credentials belong in the platform's separate secret file. Unsigned Windows and preparation-only Windows builds do not read signing credentials. Unsigned macOS builds use local defaults.

Platform build commands remain available:

```sh
pnpm --dir apps/desktop run package:win:x64
pnpm --dir apps/desktop run package:mac:arm64
pnpm --dir apps/desktop run package:mac:x64
pnpm --dir apps/desktop run package:mac:arm64:unsigned
```

Windows x64 packages require a Windows x64 build host. macOS arm64 requires Apple Silicon; macOS x64 can use Intel or Apple Silicon with Rosetta. Linux is not a supported installer target. Signed Windows builds retain certificate, hardware-token, timestamp, and installer checks. Signed macOS builds retain code-signature and notarization verification. See [Windows signing](../windows-signing/README.md) for the local signing setup.

## Runtime ownership and validation

Each target owns its package inputs, runtime, package set, unpacked application, and artifacts under `.desktop-build/targets/<target>/`. Set `DSH_DESKTOP_PACKAGE_CACHE_DIR` to an absolute directory to reuse download and package caches across checkouts. Shared downloads retain their integrity checks; mutable target outputs stay separate.

The packaged application includes the CLI runtime, Web frontend, private Desktop Host, primary runtime, and selected plugin packages. `apps/cli` and `apps/web` are required Desktop runtime inputs. Office shared textures, the embedded browser, ordinary account login, and API-key onboarding remain part of the application. `prepare-package-set.ts` filters optional native packages for the target platform and architecture.

Packaging validates runtime inventories and versions, Windows ASAR unpacking and native signatures, and the shared-texture addons before completing. Native addon preparation, Office resources, terminal commands, and primary-runtime Python dependencies remain required even though the Python SDK and wheel distribution have been removed.

## Manual installation verification

Quit the running application from its tray or application menu before running a replacement installer. Use a disposable profile or test OS account when checking installation behavior. Confirm startup, displayed version, account/API-key access, terminal tools, browser use, Office rendering, normal quit, and a recognizable retained session. Verify the artifact hash against the release artifact used for the run. [Desktop local verification](../tests/README.md) describes the retained automated coverage and manual limits.
