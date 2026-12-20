/** Validate Windows Node-API payloads through their PE export directory. */

/**
 * Reject truncated, foreign-architecture, or non-Node-API Windows DLLs.
 * @param {Buffer} bytes - Complete file bytes.
 * @param {'x64' | 'arm64'} arch - Required CPU architecture.
 * @param {string} label - File identity for diagnostics.
 * @returns {void}
 */
export function verifyWindowsNodeApi(bytes, arch, label) {
  const fail = (reason) => { throw new Error(`${label}: ${reason}`); };
  const range = (offset, size) => Number.isSafeInteger(offset) && Number.isSafeInteger(size)
    && offset >= 0 && size >= 0 && offset <= bytes.length - size;
  if (!['x64', 'arm64'].includes(arch)) fail('unsupported Windows architecture');
  if (!range(0, 64) || bytes.readUInt16LE(0) !== 0x5a4d) fail('not a PE image');
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 64 || !range(pe, 24) || bytes.readUInt32LE(pe) !== 0x4550) fail('invalid PE header');
  if (bytes.readUInt16LE(pe + 4) !== (arch === 'arm64' ? 0xaa64 : 0x8664)) fail('wrong PE architecture');
  const sectionCount = bytes.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const optionalSize = bytes.readUInt16LE(pe + 20);
  if (optionalSize < 120 || !range(optional, optionalSize) || bytes.readUInt16LE(optional) !== 0x20b
    || (bytes.readUInt16LE(pe + 22) & 0x2000) === 0) fail('expected a PE32+ DLL');
  const sections = optional + optionalSize;
  if (sectionCount === 0 || sectionCount > 96 || !range(sections, sectionCount * 40)) fail('invalid PE sections');
  const headers = bytes.readUInt32LE(optional + 60);
  if (headers < sections + sectionCount * 40 || !range(0, headers)) fail('invalid PE header size');
  const offset = (rva, size) => {
    if (rva < headers && rva + size <= headers && range(rva, size)) return rva;
    for (let index = 0; index < sectionCount; index++) {
      const section = sections + index * 40;
      const start = bytes.readUInt32LE(section + 12);
      const rawSize = bytes.readUInt32LE(section + 16);
      const raw = bytes.readUInt32LE(section + 20);
      const delta = rva - start;
      if (delta >= 0 && delta <= rawSize - size && raw >= headers && range(raw + delta, size)) return raw + delta;
    }
    fail('export address is outside file-backed sections');
  };
  if (bytes.readUInt32LE(optional + 108) < 1) fail('missing PE export directory');
  const exportRva = bytes.readUInt32LE(optional + 112);
  const exportSize = bytes.readUInt32LE(optional + 116);
  if (exportRva === 0 || exportSize < 40) fail('missing PE export directory');
  const directory = offset(exportRva, exportSize);
  const functionCount = bytes.readUInt32LE(directory + 20);
  const nameCount = bytes.readUInt32LE(directory + 24);
  if (nameCount === 0 || nameCount > 65536 || functionCount < nameCount || functionCount > 65536) {
    fail('invalid PE export count');
  }
  const functions = offset(bytes.readUInt32LE(directory + 28), functionCount * 4);
  const names = offset(bytes.readUInt32LE(directory + 32), nameCount * 4);
  const ordinals = offset(bytes.readUInt32LE(directory + 36), nameCount * 2);
  const required = new Set(['napi_register_module_v1', 'node_api_module_get_api_version_v1']);
  for (let index = 0; index < nameCount; index++) {
    const start = offset(bytes.readUInt32LE(names + index * 4), 1);
    const end = bytes.indexOf(0, start);
    if (end < start || end - start > 4096) fail('invalid PE export name');
    const name = bytes.toString('ascii', start, end);
    if (!required.has(name)) continue;
    const ordinal = bytes.readUInt16LE(ordinals + index * 2);
    if (ordinal >= functionCount) fail('invalid Node-API export ordinal');
    const address = bytes.readUInt32LE(functions + ordinal * 4);
    if (address === 0 || (address >= exportRva && address - exportRva < exportSize)) {
      fail('Node-API entry must be a defined function, not a forwarder');
    }
    offset(address, 1);
    required.delete(name);
  }
  if (required.size > 0) fail(`missing Node-API export: ${[...required].join(', ')}`);
}
