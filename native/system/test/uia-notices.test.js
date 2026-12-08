import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { canonicalUiaNotice, verifyUiaNotice, uiaNoticePath, uiaPlatformNotice } from '../scripts/uia-notices.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uia-notice-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'packages/entry');
  const platform = path.join(root, 'packages/win32-x64');
  const lock = path.join(entry, 'native/uia/Cargo.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.mkdirSync(platform, { recursive: true });
  fs.writeFileSync(lock, 'version = 4\n');
  const digest = createHash('sha256').update(fs.readFileSync(lock)).digest('hex');
  const bytes = Buffer.from(`Fixture notice\nCargo.lock SHA-256: ${digest}\nLicensed text.\n`);
  fs.writeFileSync(path.join(entry, uiaNoticePath), bytes);
  fs.writeFileSync(path.join(platform, uiaPlatformNotice), bytes);
  fs.writeFileSync(path.join(entry, 'package.json'), JSON.stringify({ name: 'entry', files: [uiaNoticePath] }));
  fs.writeFileSync(path.join(platform, 'package.json'), JSON.stringify({ name: 'platform', files: [uiaPlatformNotice] }));
  return { root, entry, platform, lock, bytes };
}

test('entry and platform publication require the same notices for the current Cargo lock', t => {
  const f = fixture(t);
  assert.deepEqual(canonicalUiaNotice(f.root), f.bytes);
  verifyUiaNotice(f.entry, f.root, true);
  verifyUiaNotice(f.platform, f.root);
});

test('a notice excluded from package files is rejected before publication', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.platform, 'package.json'), JSON.stringify({ name: 'platform', files: ['bin/'] }));
  assert.throws(() => verifyUiaNotice(f.platform, f.root), /files must include THIRD_PARTY_NOTICES/);
});

test('a missing platform notice is rejected before publication', t => {
  const f = fixture(t);
  fs.rmSync(path.join(f.platform, uiaPlatformNotice));
  assert.throws(() => verifyUiaNotice(f.platform, f.root), { code: 'ENOENT' });
});

test('altered platform license text is rejected before publication', t => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.platform, uiaPlatformNotice), 'changed');
  assert.throws(() => verifyUiaNotice(f.platform, f.root), /differ from the canonical source/);
});

test('changing Cargo.lock invalidates all notice copies until regeneration', t => {
  const f = fixture(t);
  fs.appendFileSync(f.lock, '# changed dependency resolution\n');
  assert.throws(() => verifyUiaNotice(f.entry, f.root, true), /notices are stale/);
  assert.throws(() => verifyUiaNotice(f.platform, f.root), /notices are stale/);
});
