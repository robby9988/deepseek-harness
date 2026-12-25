import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { WIN32_CAPTURE_WORKER_SCRIPT } from '../src/capture-worker-script.ts'
import { resolveDeviceWin32Config } from '../src/config.ts'
import { WIN32_INPUT_WORKER_SCRIPT } from '../src/input-worker-script.ts'
import { WIN32_UIA_WORKER_SCRIPT } from '../src/uia-worker-script.ts'

function dataUrl(code: string): string {
  return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
}

const SETTINGS = JSON.stringify({
  ...resolveDeviceWin32Config({ ocr: { enabled: true }, input: { allowTier2PostClick: true, allowTier3SendInput: true, allowedPostClickClasses: ['Btn'] } }),
  maxTextChars: 32_768,
})

describe('win32 inline worker scripts', () => {
  it('runs UIA worker protocol against mocked native module', () => {
    const mockUia = `
export class UiaSession {
  snapshot(opts) { return { snapshotId: 's1', opts }; }
  invoke(s, e) { return { completed: true, s, e }; }
  setValue(s, e, v) { return { completed: true, s, e, v }; }
  toggle(s, e) { return { completed: true, s, e }; }
  select(s, e) { return { completed: true, s, e }; }
  expandCollapse(s, e, x) { return { completed: true, s, e, x }; }
  scroll(s, e, d, a) { return { completed: true, s, e, d, a }; }
  windowOp(s, o) { return { completed: true, s, o }; }
  close() {}
}`
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', WIN32_UIA_WORKER_SCRIPT, dataUrl(mockUia), SETTINGS], {
      input: JSON.stringify({ id: '1', operation: 'uia_capabilities', args: {} }) + '\n',
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ id: '1', ok: true, value: { uia: true } })
  })

  it('runs capture and OCR worker protocol against mocked native modules', () => {
    const mockCapture = `
export const captureSupported = () => true;
export const captureWindow = () => ({ windowHandle: '1', processId: 2, sourceWidth: 1, sourceHeight: 1, region: { left: 0, top: 0, width: 1, height: 1 }, png: Uint8Array.from([1, 2, 3]) });
export const captureBurst = () => ({ windowHandle: '1', processId: 2, sourceWidth: 1, sourceHeight: 1, layout: 'static', seamContinuity: 'aligned', dirtyPct: 0, dirtyBoxes: [], keyframesCaptured: 1, keyframesDeduped: 0, quiet: true, observedMs: 10, endHash: '0123456789abcdef', anchorWidth: 1, anchorHeight: 1 });
`
    const mockOcr = 'export const ocrSupported = () => true; export const ocrWindow = () => ({ text: \'ok\', words: [] });'
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', WIN32_CAPTURE_WORKER_SCRIPT, dataUrl(mockCapture), dataUrl(mockOcr), SETTINGS], {
      input: JSON.stringify({ id: '2', operation: 'capture_capabilities', args: {} }) + '\n',
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ id: '2', ok: true, value: { capture: true } })
  })

  it('runs input and overlay worker protocol against mocked native modules', () => {
    const mockInput = `
export const queryIntegrityLevel = () => 'medium';
export const interruptInput = () => {};
export const postClick = () => ({ completed: true, deliveryGuarantee: 'best_effort_win32_message' });
export const pointerClick = () => ({ completed: true });
export const pointerDrag = () => ({ completed: true });
export const pointerScroll = () => ({ completed: true });
export const keyCombo = () => ({ completed: true });
export const typeText = () => ({ completed: true });
`
    const mockOverlay = 'export const overlaySupported = () => true; export class OverlaySession { showTarget() {} hide() {} close() {} }'
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', WIN32_INPUT_WORKER_SCRIPT, dataUrl(mockInput), dataUrl(mockOverlay), SETTINGS], {
      input: JSON.stringify({ id: '3', operation: 'query_integrity_level', args: { processId: 42, overlay: { left: 0, top: 0, width: 10, height: 10, theme: 'day' } } }) + '\n',
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ id: '3', ok: true, value: { integrityLevel: 'medium' } })
  })

  it('delivers interrupt_input while a blocking Tier-3 input runs on its worker thread', async () => {
    const { spawn } = await import('node:child_process')
    const mockBlockingInput = `
const shared = globalThis.__dshMockInputState ??= { interrupted: false };
export const queryIntegrityLevel = () => 'medium';
export const interruptInput = () => { shared.interrupted = true; };
export const postClick = () => ({ completed: true, deliveryGuarantee: 'best_effort_win32_message' });
export const pointerClick = () => ({ completed: true });
export const pointerDrag = () => ({ completed: true });
export const pointerScroll = () => ({ completed: true });
export const keyCombo = () => ({ completed: true });
export const typeText = () => ({ completed: true });
`
    const mockOverlay = 'export const overlaySupported = () => true; export class OverlaySession { showTarget() {} hide() {} close() {} }'
    const child = spawn(process.execPath, ['--input-type=module', '--eval', WIN32_INPUT_WORKER_SCRIPT, dataUrl(mockBlockingInput), dataUrl(mockOverlay), SETTINGS], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const replies: { id: string; ok: boolean; value?: unknown; error?: unknown }[] = []
    let stdoutBuf = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      for (;;) {
        const idx = stdoutBuf.indexOf('\n')
        if (idx < 0) break
        replies.push(JSON.parse(stdoutBuf.slice(0, idx)) as { id: string; ok: boolean; value?: unknown; error?: unknown })
        stdoutBuf = stdoutBuf.slice(idx + 1)
      }
    })
    child.stdin.write(JSON.stringify({ id: 't3', operation: 'type_text', args: { windowHandle: '1', processId: 2, text: 'hi' } }) + '\n')
    child.stdin.write(JSON.stringify({ id: 'int', operation: 'interrupt_input', args: {} }) + '\n')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for worker replies')), 10_000)
      const check = () => {
        if (replies.length >= 2) {
          clearTimeout(timer)
          resolve()
        } else {
          setTimeout(check, 20)
        }
      }
      check()
    })
    child.stdin.end()
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
    expect(replies.find(r => r.id === 'int')).toEqual({ id: 'int', ok: true, value: { interrupted: true } })
    expect(replies.find(r => r.id === 't3')).toEqual({ id: 't3', ok: true, value: { completed: true } })
  })
})
