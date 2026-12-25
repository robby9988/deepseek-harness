/**
 * Windows 11 `DeviceProvider` plugin (`@deepseek-ai/dsh-device-win32`): registers `win32:local`
 * on `ctx.deviceControl` using isolated UIA, WGC capture/burst/OCR, UIPI-gated input, and
 * `WDA_EXCLUDEFROMCAPTURE` overlay helper processes.
 * @module @deepseek-ai/dsh-device-win32
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-attachment'
import { DeviceControlError } from '@deepseek-ai/dsh-device-control'
import type {} from '@deepseek-ai/dsh-subprocess'
import { deviceWin32Config, resolveDeviceWin32Config, type DeviceWin32ConfigInput } from './config.ts'
import { registerDesktopDrive } from './desktop-drive.ts'
import { Win32DeviceProvider } from './provider.ts'
import { Win32Worker } from './worker-client.ts'

/** Loader name for the Windows 11 device-control provider plugin. */
export const name = 'device-win32'
/** Required services: device-control gateway and subprocess runtime. */
export const inject = ['deviceControl', 'subprocess']
/** Validated configuration shape accepted by the Loader. */
export interface Config extends DeviceWin32ConfigInput {}
/** Schemastery config schema; dangerous capabilities remain opt-in. */
export const Config = deviceWin32Config

/**
 * Probe the execution platform and register `win32:local` on `ctx.deviceControl` on Windows.
 * Exits cleanly without registering on non-Windows platforms.
 * @param ctx - plugin context carrying `deviceControl` and `subprocess`.
 * @param config - provider budgets, OCR, Tier-2/Tier-3 opt-in, overlay, and `desktopDrive` settings.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const resolved = resolveDeviceWin32Config(config)
  const lifecycle = new AbortController()
  const stop = (): void => {
    lifecycle.abort(new DeviceControlError('The Win32 device provider plugin was unloaded.', 'DEVICE_DISPOSED'))
  }
  ctx.effect(() => stop)
  const environment = await ctx.subprocess.terminalEnvironment(lifecycle.signal)
  if (environment.platform !== 'windows') return
  if (!ctx.subprocess.supportsHostNodeWorkers) {
    throw new DeviceControlError('Windows 11 device control requires host-local Node workers.', 'DEVICE_UNAVAILABLE')
  }
  const provider = new Win32DeviceProvider({
    config: resolved,
    getGatewayConfig: () => ctx.deviceControl.config,
    getAttachments: () => ctx.get('attachments'),
    createWorker: kind => new Win32Worker(ctx.subprocess, resolved, kind, () => ctx.deviceControl.config.feedback.maxTextChars),
  })
  ctx.effect(() => () => provider.dispose(), 'device-win32.provider')
  await provider.probe(lifecycle.signal)
  lifecycle.signal.throwIfAborted()
  ctx.deviceControl.registerProvider(provider)
  if (resolved.desktopDrive) {
    registerDesktopDrive(ctx, {
      maxSnapshotBytes: resolved.maxResultBytes,
      snapshotTtlMs: resolved.uia.snapshotTtlMs,
    })
  }
}

export { deviceWin32Config, resolveDeviceWin32Config } from './config.ts'
export type {
  DeviceWin32CaptureConfig,
  DeviceWin32Config,
  DeviceWin32ConfigInput,
  DeviceWin32InputConfig,
  DeviceWin32OcrConfig,
  DeviceWin32OverlayConfig,
  DeviceWin32UiaConfig,
} from './config.ts'
export {
  buildSomBadges,
  computeNormBox,
  computeSnapshotHash,
  isValidPngHeader,
  mapMaskRectsToNative,
  mapNativeError,
  mapNormPointToPhysical,
  mapOcrWordsToNodes,
  mapTargetRecord,
  mapUiaBounds,
  mapUiaControlType,
  mapUiaSnapshot,
  mapUiaState,
  parseOcrResult,
  parseUiaSnapshot,
  WIN32_DEVICE_ID,
} from './mapping.ts'
export type { MappedUiaSnapshot } from './mapping.ts'
export { Win32DeviceProvider } from './provider.ts'
export type { Win32DeviceProviderDeps } from './provider.ts'
export { Win32Worker } from './worker-client.ts'
export type { Win32WorkerKind, Win32WorkerPort } from './worker-client.ts'
export { registerDesktopDrive } from './desktop-drive.ts'
export type { DesktopDriveOptions } from './desktop-drive.ts'
export { desktopDriveInstallScript, desktopDriveUpdateScript, desktopProviderSource } from './desktop-drive-script.ts'
export { captureFrameLimit, WIN32_CAPTURE_WORKER_SCRIPT } from './capture-worker-script.ts'
export { WIN32_UIA_WORKER_SCRIPT } from './uia-worker-script.ts'
export { WIN32_INPUT_WORKER_SCRIPT } from './input-worker-script.ts'
export { WIN32_WINDOWS_LIST_SCRIPT } from './windows-list-script.ts'
