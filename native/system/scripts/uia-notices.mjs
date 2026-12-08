/** Verify that UIA source and platform tarballs carry the same locked dependency notices. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const uiaNoticePath = 'native/uia/THIRD_PARTY_NOTICES.txt';
export const uiaPlatformNotice = 'THIRD_PARTY_NOTICES.txt';

/**
 * Read canonical notices whose input hash matches the checked-in Cargo lock.
 * @param {string} root - Native workspace directory.
 * @returns {Buffer} Canonical notice bytes.
 */
export function canonicalUiaNotice(root) {
  const entry = join(root, 'packages/entry');
  const bytes = readFileSync(join(entry, uiaNoticePath));
  const lock = readFileSync(join(entry, 'native/uia/Cargo.lock'));
  const sha256 = createHash('sha256').update(lock).digest('hex');
  if (!bytes.toString('utf8').includes(`\nCargo.lock SHA-256: ${sha256}\n`)) {
    throw new Error('UIA third-party notices are stale; run scripts/generate-uia-notices.mjs with the locked Cargo sources');
  }
  return bytes;
}

/**
 * Require the declared, byte-identical notice in a source or platform package.
 * @param {string} packageDir - Package being prepared for publication.
 * @param {string} root - Native workspace directory.
 * @param {boolean} [entry=false] - Whether this is the source entry package.
 * @returns {void}
 */
export function verifyUiaNotice(packageDir, root, entry = false) {
  const relative = entry ? uiaNoticePath : uiaPlatformNotice;
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  if (!manifest.files?.includes(relative)) throw new Error(`${manifest.name}: files must include ${relative}`);
  const canonical = canonicalUiaNotice(root);
  if (!readFileSync(join(packageDir, relative)).equals(canonical)) {
    throw new Error(`${manifest.name}: UIA third-party notices differ from the canonical source`);
  }
}
