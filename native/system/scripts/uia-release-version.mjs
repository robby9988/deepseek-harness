/** Keep the auditable UIA crate and its Cargo lock entry aligned with the npm family. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const uiaCrateDirectory = 'packages/entry/native/uia';
export const uiaVersionFiles = [`${uiaCrateDirectory}/Cargo.toml`, `${uiaCrateDirectory}/Cargo.lock`];
const crateName = 'dsh-windows-uia';

function singleString(section, name, label) {
  const matches = [...section.matchAll(new RegExp(`^${name}\\s*=\\s*"([^"\\r\\n]+)"[ \\t]*(?:#.*)?\\r?$`, 'gm'))];
  if (matches.length !== 1) throw new Error(`${label}: expected one ${name} string`);
  return matches[0][1];
}

function manifestPackage(contents) {
  const sections = contents.split(/(?=^\[)/m).filter(section => /^\[package\]\r?$/m.test(section));
  if (sections.length !== 1 || singleString(sections[0], 'name', 'UIA Cargo.toml') !== crateName) {
    throw new Error('UIA Cargo.toml: expected one dsh-windows-uia package');
  }
  singleString(sections[0], 'version', 'UIA Cargo.toml');
  return sections[0];
}

/**
 * Read the crate version and its independently generated Cargo lock version.
 * @param {string} root - Native workspace directory.
 * @returns {{manifest: string, lock: string}} Versions that must equal the npm family.
 */
export function uiaReleaseVersions(root) {
  const manifest = manifestPackage(readFileSync(join(root, uiaVersionFiles[0]), 'utf8'));
  const lock = readFileSync(join(root, uiaVersionFiles[1]), 'utf8');
  const packages = lock.split(/(?=^\[\[package\]\])/m)
    .filter(section => /^name\s*=\s*"dsh-windows-uia"[ \t]*\r?$/m.test(section));
  if (packages.length !== 1) throw new Error('UIA Cargo.lock: expected one dsh-windows-uia package');
  return {
    manifest: singleString(manifest, 'version', 'UIA Cargo.toml'),
    lock: singleString(packages[0], 'version', 'UIA Cargo.lock'),
  };
}

/**
 * Update only the UIA package version; Cargo owns regenerating its lock entry.
 * @param {string} root - Native workspace directory.
 * @param {string} version - Validated release version.
 * @returns {void}
 */
export function writeUiaManifestVersion(root, version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error('UIA release version is invalid');
  const file = join(root, uiaVersionFiles[0]);
  const contents = readFileSync(file, 'utf8');
  const section = manifestPackage(contents);
  const updated = section.replace(/^(version\s*=\s*")[^"\r\n]+(")/m, (_match, prefix, suffix) => prefix + version + suffix);
  writeFileSync(file, contents.replace(section, updated));
}
