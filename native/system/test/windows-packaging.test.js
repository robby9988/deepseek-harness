/** Windows package metadata and PE parser checks; real addon execution belongs to the Windows native fixture. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { verifyWindowsNodeApi } from '../scripts/pe-node-api.mjs';
import { verifyPlatformBinaries, root } from '../scripts/repo.mjs';
import { packageCommand } from '../scripts/package-command.mjs';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-windows-package-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An explicit export directory distinguishes registered symbols from unrelated byte strings.
function pe(arch = 'x64') {
  const bytes = Buffer.alloc(1536);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE(arch === 'arm64' ? 0xaa64 : 0x8664, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(240, 0x94);
  bytes.writeUInt16LE(0x2000, 0x96);
  bytes.writeUInt16LE(0x20b, 0x98);
  bytes.writeUInt32LE(512, 0x98 + 60);
  bytes.writeUInt32LE(16, 0x98 + 108);
  bytes.writeUInt32LE(0x1000, 0x98 + 112);
  bytes.writeUInt32LE(0x180, 0x98 + 116);
  const section = 0x98 + 240;
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(1024, section + 16);
  bytes.writeUInt32LE(512, section + 20);
  bytes.writeUInt32LE(2, 512 + 20);
  bytes.writeUInt32LE(2, 512 + 24);
  bytes.writeUInt32LE(0x1040, 512 + 28);
  bytes.writeUInt32LE(0x1050, 512 + 32);
  bytes.writeUInt32LE(0x1060, 512 + 36);
  bytes.writeUInt32LE(0x1200, 576);
  bytes.writeUInt32LE(0x1208, 580);
  bytes.writeUInt32LE(0x1080, 592);
  bytes.writeUInt32LE(0x10a0, 596);
  bytes.writeUInt16LE(0, 608);
  bytes.writeUInt16LE(1, 610);
  bytes.write('napi_register_module_v1\0', 640);
  bytes.write('node_api_module_get_api_version_v1\0', 672);
  return bytes;
}

function windowsPackage(t, arch) {
  const dir = temporary(t);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', os: ['win32'], cpu: [arch],
    files: ['bin/', 'THIRD_PARTY_NOTICES.txt'] }));
  fs.copyFileSync(path.join(root, 'packages/entry/native/uia/THIRD_PARTY_NOTICES.txt'), path.join(dir, 'THIRD_PARTY_NOTICES.txt'));
  fs.writeFileSync(path.join(dir, 'prebuilds.json'), JSON.stringify({ platform: `win32-${arch}`,
    binaries: [{ tool: 'uia', kind: 'node-api', napi: 8, path: 'bin/uia.node' }] }));
  fs.writeFileSync(path.join(dir, 'bin/uia.node'), pe(arch));
  return dir;
}

for (const arch of ['x64', 'arm64']) {
  test(`accepts declared Windows ${arch} UIA payload with real Node-API export entries`, (t) => {
    assert.deepEqual(verifyPlatformBinaries(windowsPackage(t, arch)), { name: 'fixture', count: 1 });
  });
}

for (const [name, change, error] of [
  ['missing', dir => fs.rmSync(path.join(dir, 'THIRD_PARTY_NOTICES.txt')), /ENOENT/],
  ['altered', dir => fs.appendFileSync(path.join(dir, 'THIRD_PARTY_NOTICES.txt'), 'changed'), /differ from the canonical source/],
  ['excluded', dir => {
    const file = path.join(dir, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.files = ['bin/'];
    fs.writeFileSync(file, JSON.stringify(manifest));
  }, /files must include/],
]) {
  test(`platform prepack rejects ${name} Windows license notices`, t => {
    const dir = windowsPackage(t, 'x64');
    change(dir);
    assert.throws(() => verifyPlatformBinaries(dir), error);
  });
}

for (const [name, change, error] of [
  ['DOS magic', b => b.writeUInt16LE(0, 0), /PE image/],
  ['PE offset', b => b.writeUInt32LE(0xffffffff, 0x3c), /PE header/],
  ['CPU', b => b.writeUInt16LE(0xaa64, 0x84), /architecture/],
  ['PE32 header', b => b.writeUInt16LE(0x10b, 0x98), /PE32\+/],
  ['executable instead of DLL', b => b.writeUInt16LE(0, 0x96), /DLL/],
  ['section count', b => b.writeUInt16LE(0xffff, 0x86), /sections/],
  ['header size', b => b.writeUInt32LE(1, 0x98 + 60), /header size/],
  ['export directory', b => b.writeUInt32LE(0, 0x98 + 112), /export directory/],
  ['export table count', b => b.writeUInt32LE(0xffffffff, 512 + 24), /export count/],
  ['unmapped export names', b => b.writeUInt32LE(0xffffffff, 512 + 32), /outside/],
  ['invalid ordinal', b => b.writeUInt16LE(2, 608), /ordinal/],
  ['forwarder instead of code', b => b.writeUInt32LE(0x1100, 576), /forwarder/],
  ['unmapped function', b => b.writeUInt32LE(0xffffffff, 576), /outside/],
  ['missing registered name', b => b.write('x', 640), /missing Node-API/],
  ['non-terminated export name', b => b.fill(65, 672), /export name/],
]) {
  test(`rejects malformed Windows ${name}`, () => {
    const bytes = pe();
    change(bytes);
    assert.throws(() => verifyWindowsNodeApi(bytes, 'x64', 'fixture'), error);
  });
}

test('ignores Node-API strings that do not appear in the export name table', () => {
  const bytes = pe();
  bytes.writeUInt32LE(1, 512 + 24);
  assert.throws(() => verifyWindowsNodeApi(bytes, 'x64', 'fixture'), /missing Node-API/);
});

test('derives Windows native runners from the same checked-in platform declarations', () => {
  const script = fileURLToPath(new URL('../scripts/github-matrix.mjs', import.meta.url));
  for (const kind of ['ci', 'release-prebuild']) {
    const result = spawnSync(process.execPath, [script, kind], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    const rows = JSON.parse(result.stdout).include.filter(row => row.platform.startsWith('win32-'));
    assert.deepEqual(rows.map(row => [row.platform, row.runner]), [
      ['win32-arm64', 'windows-11-arm'], ['win32-x64', 'windows-2025'],
    ]);
  }
  const entry = JSON.parse(fs.readFileSync(path.join(root, 'packages/entry/package.json'), 'utf8'));
  for (const arch of ['x64', 'arm64']) {
    assert.equal(entry.optionalDependencies[`@deepseek-ai/node-addon-system-win32-${arch}`], 'workspace:~');
  }
  assert.deepEqual(entry.exports['./uia'], { types: './lib/uia.d.ts', default: './lib/uia.js' });
  assert.deepEqual(entry.exports['./capture'], { types: './lib/capture.d.ts', default: './lib/capture.js' });
});

test('POSIX package-manager invocation retains separate argv values', () => {
  const args = ['pack', 'a path & value'];
  assert.deepEqual(packageCommand('npm', args, { platform: 'linux' }), { command: 'npm', args });
});

test('Windows package-manager lookup resolves installed CLI files without a command shell', (t) => {
  const dir = temporary(t);
  const executable = path.join(dir, 'node/node.exe');
  const npm = path.join(dir, 'node/node_modules/npm/bin/npm-cli.js');
  fs.mkdirSync(path.dirname(npm), { recursive: true });
  fs.writeFileSync(npm, '');
  const args = ['pack', 'a path & value'];
  assert.deepEqual(packageCommand('npm', args, { platform: 'win32', executable, environment: {} }), {
    command: executable, args: [npm, ...args],
  });
  const pnpm = path.join(dir, 'tools/node_modules/pnpm/bin/pnpm.cjs');
  fs.mkdirSync(path.dirname(pnpm), { recursive: true });
  fs.writeFileSync(pnpm, '');
  assert.deepEqual(packageCommand('pnpm', args, {
    platform: 'win32', executable, environment: { Path: path.join(dir, 'tools/node_modules/.bin') },
  }), { command: executable, args: [pnpm, ...args] });
  fs.writeFileSync(path.join(dir, 'tools/node_modules/pnpm/package.json'), JSON.stringify({ name: 'pnpm' }));
  assert.deepEqual(packageCommand('pnpm', args, {
    platform: 'win32', executable, environment: { npm_execpath: pnpm },
  }), { command: executable, args: [pnpm, ...args] });
});

test('Windows package-manager lookup supports standalone pnpm and rejects a missing CLI', (t) => {
  const dir = temporary(t);
  const executable = path.join(dir, 'node.exe');
  assert.throws(() => packageCommand('pnpm', [], { platform: 'win32', executable, environment: {} }), /not found/);
  const standalone = path.join(dir, 'pnpm.exe');
  fs.writeFileSync(standalone, '');
  assert.deepEqual(packageCommand('pnpm', ['pack'], { platform: 'win32', executable, environment: {} }), {
    command: standalone, args: ['pack'],
  });
});
