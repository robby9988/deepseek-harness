# Packaging

The family publishes one ESM entry package plus OS/CPU-selected optional platform packages. All share one version; platform packages publish before the entry.

## Payloads

The entry package exports the Landlock API at `./landlock-run`, the asynchronous lock API at `./flock`, Windows UI Automation at `./uia`, and single-window capture at `./capture`, with C and Rust sources included for auditability. There is no root export. Platform packages contain no JavaScript.

- Linux: `bin/landlock-run`, `bin/glibc/system.node`, and `bin/musl/system.node`.
- macOS: `bin/system.node`.
- Windows x64/arm64: `bin/uia.node`.

The entry distributes the canonical UIA `native/uia/THIRD_PARTY_NOTICES.txt`; both Windows platform packages carry an identical `THIRD_PARTY_NOTICES.txt`. The generator reads locked x64/arm64 Cargo metadata and downloaded crate license/copyright files, with pinned upstream license sources for archives that omit their text. Identical texts appear once. Prepack checks the Cargo.lock hash, declared notice inclusion, and byte equality; installed-artifact verification checks the packed copies again.

`package.json` supplies OS/CPU metadata; `prebuilds.json` supplies tool, binary kind, path, and addon Node-API/libc metadata. CI matrices and release assembly derive from those files. Nested paths remain intact in uploaded artifacts and tarballs.

## Installation and use

Neither entry nor platform packages have installation lifecycle scripts. The entry resolves its matching optional package when a native operation needs it. Optional means that the package manager selects a platform, not that a requested lock can succeed without its binding.

The `./landlock-run` API stays importable without native payloads and reports unavailable enforcement through its probe. The flock entry is also lazy at import; acquisition reports a missing or unloadable addon instead of compiling or granting an unprotected lock.

## Pack verification

Platform tarballs use npm pack to preserve the launcher's executable bit. The entry uses pnpm pack to convert workspace dependency versions. Prepack rejects missing or undeclared payloads, invalid ELF/Mach-O/PE architecture or type, addons without Node-API exports, and launchers without executable permission.

Maintained manifests identify the public source repository. When `GITHUB_REPOSITORY` is set, the release packer copies packages and prepack scripts into a temporary workspace and sets the copied manifests' repository URL from that workflow repository and `GITHUB_SERVER_URL` (default `https://github.com`). The published tarballs and npm Repository link identify that workflow repository; source manifests retain the public source home. GitHub Actions requires a valid repository identity; local packing without workflow context retains the public source URL. The temporary workspace also carries the repository root license so pnpm retains its usual inheritance when an entry has no package-local license. Staging is removed after packing or a prepack failure, and publication consumes the resulting tarballs unchanged.

The installed-artifact rehearsal verifies concrete dependency versions and absence of installation hooks, performs an offline npm install from local tarballs, and compares installed bytes with build outputs. It then exercises flock contention/close release, probes the installed Landlock launcher, and constructs/closes an installed Windows UIA session on its matching host; real confinement remains required on enforcing CI kernels.

## Desktop distribution

Windows Desktop packaging builds the matching UIA platform package and places its local tarball beside the entry tarball in the native package set. The prepared runtime consumes these packages before its PE signing and inventory stages. Platform packages require no installation-time compiler, driver, or separate VC runtime. Native arm64 package publication and verification do not add an arm64 Desktop installer target; Desktop packaging remains limited to its declared targets.
