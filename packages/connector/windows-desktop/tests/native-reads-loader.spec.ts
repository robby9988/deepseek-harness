/** Foreground read and notification source metadata survive real Session logging and model replay. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

it('logs a foreground query and an allowlisted notice before the model consumes them', async () => {
  const driver = fileURLToPath(new URL('./fixtures/native-reads/driver.ts', import.meta.url))
  const result = await runLoaderSmoke({
    label: 'Windows native reads Loader', tempDirPrefix: 'windows-native-reads-loader-', binScript: driver, libBinScript: driver,
    configPath: fileURLToPath(new URL('./fixtures/native-reads/cordis.yml', import.meta.url)),
    tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
    inspect: async (cwd) => {
      const report = JSON.parse(await readFile(join(cwd, 'native-reads-report.json'), 'utf8')) as {
        output: string
        events: SessionEvent[]
        operations: string[]
        started: number
        exited: number
        activeAtProviderDisposal: number
      }
      expect(report.output).toBe('The window says “Review required”. The notification requests a review draft; nothing was sent.')
      expect(report.events.filter(event => event.type === 'tool/result')).toHaveLength(1)
      expect(report.events.find(event => event.type === 'user/message' && event.data.source?.kind === 'windows-notification')).toMatchObject({
        data: { source: { kind: 'windows-notification', appId: 'Allowed.App', notificationId: 7, createdAt: '133333333333333333', form: 'notice' } },
      })
      expect(report.events.filter(event => event.type === 'approval/decided')).toEqual([])
      expect(report.operations).toContain('system_query')
      expect(report.operations.some(operation => /ocr_window|capture_window|send|write|invoke/.test(operation))).toBe(false)
      expect(report.exited).toBe(report.started)
      expect(report.activeAtProviderDisposal).toBe(0)
    },
  })
  expect(result.stderr).toBe('')
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
