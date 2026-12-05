import { defineConfig } from 'tsdown'

/** Build the Host facade and its private SQLite workers separately. */
export default defineConfig(({ env }) => env?.DSH_BUILD_FACE === 'client' ? [] : [
  {
    entry: ['lib/types/index.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
  {
    entry: ['lib/types/worker.js'],
    // The CJS worker also owns JSONL's ESM-only queue closure; a bare Node worker has no interop loader.
    deps: { alwaysBundle: [/^@deepseek-ai\/(?!node-addon-system)/, /^(?:p-limit|yocto-queue)(?:\/|$)/] },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
