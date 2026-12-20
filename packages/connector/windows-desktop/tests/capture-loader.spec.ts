/** Captures reach the model only after real attachment persistence in an actual Loader composition. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

interface CaptureLoaderReport {
  names: string[]
  output: string
  transcript: { text: string; isError: boolean; images: { width: number; height: number; attachmentId: string }[] }[]
  stored: { ref: { attachmentId: string; width: number; height: number }; base64: string }[]
  decisions: string[]
  operations: string[]
  captures: { windowHandle: string; processId: number; region: { left: number; top: number; width: number; height: number } }[]
  launches: { argv: string[]; capture: boolean; office: boolean; electronRunAsNode?: string }[]
  started: number
  exited: number
  activeAtProviderDisposal: number
  waitsAtProviderDisposal: number
}

describe('window capture through the real Loader and AgentLoop', () => {
  it.each([false, true])('persists image results or refuses a text-only model (%s)', async (textOnly) => {
    const driver = fileURLToPath(new URL('./fixtures/capture/driver.ts', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'Windows capture Loader composition', tempDirPrefix: 'windows-capture-loader-',
      binScript: driver, libBinScript: driver,
      configPath: fileURLToPath(new URL('./fixtures/capture/cordis.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      env: { DSH_CAPTURE_TEXT_ONLY: textOnly ? '1' : '' },
      inspect: async (cwd) => {
        const report = JSON.parse(await readFile(join(cwd, 'capture-loader-report.json'), 'utf8')) as CaptureLoaderReport
        expect(report.names).toContain('windows_capture_window')
        expect(report.names.some(name => name.startsWith('windows_uia_'))).toBe(false)
        expect(report.decisions).toEqual([])
        expect(report.activeAtProviderDisposal).toBe(0)
        expect(report.exited).toBe(report.started)
        expect(report.waitsAtProviderDisposal).toBe(report.started)
        expect(report.launches.filter(launch => launch.capture)).toHaveLength(textOnly ? 1 : 2)
        for (const launch of report.launches.filter(launch => launch.capture)) {
          expect(launch.argv).toEqual(expect.arrayContaining(['--input-type=module', '--eval']))
          expect(launch.office).toBe(false)
          expect(launch.electronRunAsNode).toBe('1')
        }
        if (textOnly) {
          expect(report.output).toBe('The model cannot accept window images.')
          expect(report.transcript).toHaveLength(1)
          expect(report.transcript[0]).toMatchObject({ isError: true, images: [] })
          expect(report.stored).toEqual([])
          expect(report.captures).toEqual([])
          expect(report.operations).toEqual(['capabilities', 'capture_capabilities'])
          await expect(readFile(join(cwd, 'capture-observed.json'))).rejects.toMatchObject({ code: 'ENOENT' })
          return
        }
        expect(report.output).toBe('Captured the window and its center pixel.')
        expect(report.operations).toEqual(['capabilities', 'capture_capabilities', 'capture_window', 'capture_window'])
        expect(report.transcript.map(item => item.isError)).toEqual([false, false])
        expect(report.transcript.map(item => item.images.map(image => [image.width, image.height])))
          .toEqual([[[3, 3]], [[1, 1]]])
        expect(report.stored.map(item => item.base64)).toEqual([
          'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAEElEQVR4nGP4z8AAQQxYWACPjgj4kWPEuQAAAABJRU5ErkJggg==',
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        ])
        expect(report.stored.map(item => item.ref.attachmentId))
          .toEqual(report.transcript.flatMap(item => item.images.map(image => image.attachmentId)))
        expect(report.transcript.every(item => !item.text.includes('pngBase64'))).toBe(true)
        expect(await readFile(join(cwd, 'capture-observed.json'), 'utf8')).toBe(
          '[{"windowHandle":"0x65","processId":42,"region":{"left":0,"top":0,"width":3,"height":3}},' +
          '{"windowHandle":"0x65","processId":42,"region":{"left":1,"top":1,"width":1,"height":1}}]\n',
        )
      },
    })
    expect(result.stderr).toBe('')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
