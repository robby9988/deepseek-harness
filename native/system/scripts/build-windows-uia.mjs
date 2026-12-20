/** Build the Windows UI Automation Node-API payload; installs never invoke this script. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyWindowsNodeApi } from './pe-node-api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({ options: { arch: { type: 'string' }, check: { type: 'boolean' } } });
const arch = values.arch ?? process.arch;
if (arch !== 'x64' && arch !== 'arm64') throw new Error(`UIA native build: unsupported architecture ${arch}`);
const target = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
const crate = join(root, 'packages/entry/native/uia');
const output = join(root, 'packages', `win32-${arch}`, 'bin/uia.node');
if (!values.check) {
  if (process.platform !== 'win32') throw new Error('UIA native build requires a Windows builder');
  const pin = /channel\s*=\s*"([^"]+)"/u.exec(readFileSync(join(crate, 'rust-toolchain.toml'), 'utf8'))?.[1];
  if (!pin) throw new Error('UIA native build: Rust toolchain pin is missing');
  const temporary = process.env.CARGO_TARGET_DIR === undefined;
  const targetRoot = temporary ? mkdtempSync(join(tmpdir(), 'dsh-uia-build-')) : resolve(crate, process.env.CARGO_TARGET_DIR);
  const withinPackage = relative(join(root, 'packages/entry'), targetRoot);
  try {
    if (!isAbsolute(withinPackage) && withinPackage !== '..' && !withinPackage.startsWith(`..${sep}`)) {
      throw new Error('UIA native build: CARGO_TARGET_DIR must be outside the entry package');
    }
    const result = spawnSync('cargo', [`+${pin}`, 'rustc', '--lib', '--locked', '--release', '--manifest-path', join(crate, 'Cargo.toml'),
      '--target', target, '--', '-C', 'target-feature=+crt-static'], {
      cwd: crate, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: targetRoot },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`UIA native build failed (${result.status ?? result.signal})`);
    const bytes = readFileSync(join(targetRoot, target, 'release/dsh_windows_uia.dll'));
    verifyWindowsNodeApi(bytes, arch, output);
    mkdirSync(dirname(output), { recursive: true });
    const staging = mkdtempSync(join(dirname(output), '.uia-publish-'));
    try {
      const pending = join(staging, 'uia.node');
      writeFileSync(pending, bytes);
      renameSync(pending, output);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    if (temporary) rmSync(targetRoot, { recursive: true, force: true });
  }
}
const bytes = readFileSync(output);
verifyWindowsNodeApi(bytes, arch, output);
console.log(`Verified UIA ${arch} Node-API v8 (${bytes.length} bytes, SHA-256 ${createHash('sha256').update(bytes).digest('hex')})`);
