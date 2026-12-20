/** A real managed stdio server is discovered, exposed lazily, and removed by Loader disposal. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke, LOADER_SMOKE_TEST_TIMEOUT_MS } from '@deepseek-ai/dsh-loader-smoke'

it('mounts reviewed ODR selections through the actual manager and removes their tools on unload', async () => {
  const driver = fileURLToPath(new URL('./fixtures/loader/driver.ts', import.meta.url))
  const result = await runLoaderSmoke({
    label: 'Windows ODR Loader composition', tempDirPrefix: 'odr-loader-', binScript: driver, libBinScript: driver,
    configPath: fileURLToPath(new URL('./fixtures/loader/cordis.yml', import.meta.url)),
    tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)), sourceImport: 'tsx/esm',
    env: { DSH_ODR_FIXTURE_SERVER: fileURLToPath(new URL('./fixtures/loader/server.mjs', import.meta.url)) },
    inspect: async (cwd) => {
      const report: unknown = JSON.parse(await readFile(join(cwd, 'registry-report.json'), 'utf8'))
      expect(report).toEqual({ before: ['mcp__odr_demo__load_tools', 'mcp__odr_demo__search_tools'], after: [], configured: [] })
    },
  })
  expect(result.stderr).not.toContain('UNHANDLED')
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
