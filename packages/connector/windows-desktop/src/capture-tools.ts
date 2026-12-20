/** Read-only window screenshots admitted through the current model and attachment policy. */
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { WindowsDesktopError } from './error.ts'
import type { DesktopConfig, DesktopInvoke } from './types.ts'

interface Region { left: number; top: number; width: number; height: number }
interface CaptureArgs { windowHandle: string; processId: number; region?: Region }
interface ImageLimits { maxImageBytes: number; maxImagePixels: number; maxDimension: number }

const REGION = {
  type: 'object', additionalProperties: false,
  properties: {
    left: { type: 'integer', required: true }, top: { type: 'integer', required: true },
    width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
  },
} as const

function services(ctx: Context) {
  const attachments = ctx.get('attachments')
  const llm = ctx.get('llm')
  if (attachments === undefined || llm === undefined) {
    throw new WindowsDesktopError('Window capture requires the attachment and model services.', 'WINDOWS_DESKTOP_UNAVAILABLE')
  }
  return { attachments, llm }
}

/**
 * Refuse explicit capture enablement without its image admission services.
 * @param ctx - connector context with optional attachment and model services.
 */
export function assertCaptureServices(ctx: Context): void {
  services(ctx)
}

function validHandle(value: string): boolean {
  return /^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.exec(value)?.[0] === value
    && BigInt(value) > 0n && BigInt(value) <= 0xffffffffffffffffn
}

function integer(value: JsonValue | undefined, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function record(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validRegion(value: Record<string, JsonValue>, max: number): value is Record<string, JsonValue> & Region {
  return integer(value.left, 0, max) && integer(value.top, 0, max)
    && integer(value.width, 1, max) && integer(value.height, 1, max)
}

function protocol(message: string): never {
  throw new WindowsDesktopError(message, 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
}

function decodeCapture(
  value: Record<string, JsonValue>, args: CaptureArgs, config: DesktopConfig, limits: ImageLimits,
) {
  if (typeof value.windowHandle !== 'string' || !validHandle(value.windowHandle)
    || BigInt(value.windowHandle) !== BigInt(args.windowHandle) || value.processId !== args.processId) {
    protocol('Captured window identity did not match the requested target.')
  }
  if (!integer(value.sourceWidth, 1, limits.maxDimension) || !integer(value.sourceHeight, 1, limits.maxDimension)
    || value.sourceWidth * value.sourceHeight > config.capture.maxFramePixels
    || !record(value.region) || !validRegion(value.region, limits.maxDimension)) {
    protocol('Invalid capture dimensions or region.')
  }
  const { sourceWidth, sourceHeight, region } = value
  if (region.left + region.width > sourceWidth || region.top + region.height > sourceHeight
    || region.width * region.height > limits.maxImagePixels) protocol('Capture region exceeded the image bounds.')
  const expected = args.region ?? { left: 0, top: 0, width: sourceWidth, height: sourceHeight }
  if (region.left !== expected.left || region.top !== expected.top
    || region.width !== expected.width || region.height !== expected.height) {
    protocol('Captured region did not match the requested region.')
  }
  if (typeof value.pngBase64 !== 'string' || value.pngBase64.length > 4 * Math.ceil(limits.maxImageBytes / 3)) {
    throw new WindowsDesktopError('Captured PNG exceeded the image byte limit.', 'WINDOWS_DESKTOP_OUTPUT_LIMIT')
  }
  const data = Buffer.from(value.pngBase64, 'base64')
  if (data.byteLength > limits.maxImageBytes) {
    throw new WindowsDesktopError('Captured PNG exceeded the image byte limit.', 'WINDOWS_DESKTOP_OUTPUT_LIMIT')
  }
  if (data.toString('base64') !== value.pngBase64 || data.length < 24
    || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR'
    || data.readUInt32BE(16) !== region.width || data.readUInt32BE(20) !== region.height) {
    protocol('Captured PNG did not match its declared region.')
  }
  return {
    windowHandle: value.windowHandle, processId: args.processId, sourceWidth, sourceHeight,
    region: { left: region.left, top: region.top, width: region.width, height: region.height }, data,
  }
}

/**
 * Register explicitly targeted window capture with image capability checks before acquisition.
 * @param ctx - tool context with optional attachment and model services.
 * @param config - validated native image and frame budgets.
 * @param invoke - Agent-owned managed capture dispatch.
 * @param lifecycle - connector lifetime, cancelling capture and preventing late image publication.
 */
export function registerCaptureTools(ctx: Context, config: DesktopConfig, invoke: DesktopInvoke, lifecycle: AbortSignal): void {
  if (!config.capture.enabled) return
  assertCaptureServices(ctx)
  ctx.inject(['attachments', 'llm'], (scope) => {
    const admission = new AbortController()
    scope.effect(() => () => {
      admission.abort(new WindowsDesktopError('Image admission services were unloaded.', 'WINDOWS_DESKTOP_UNAVAILABLE'))
    })
    scope.tools.register(defineTool({
      name: 'windows_capture_window',
      description: 'Capture one explicitly identified Windows window without bringing it to the foreground. Use the window handle and process id from a desktop query or UI Automation snapshot. An optional region selects physical pixels relative to that window; unavailable windows are reported without selecting another target.',
      parameters: {
        windowHandle: { type: 'string', required: true, description: 'Nonzero HWND as a decimal or 0x hexadecimal string.' },
        processId: { type: 'integer', required: true, description: 'Process id owning the selected window.' },
        region: { ...REGION, description: 'Optional rectangle inside the source window, in physical pixels; left/top start at zero and width/height must be positive.' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            windowHandle: { type: 'string', required: true }, processId: { type: 'integer', required: true },
            sourceWidth: { type: 'integer', required: true }, sourceHeight: { type: 'integer', required: true },
            region: { ...REGION, required: true },
            image: {
              type: 'object', additionalProperties: false, required: true,
              properties: {
                attachmentId: { type: 'string', required: true },
                mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
                bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
                name: { type: 'string' },
                originalDimensions: {
                  type: 'object', additionalProperties: false,
                  properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
                },
              },
            },
          },
        },
        render: (_args, value) => [
          { type: 'text', text: JSON.stringify(value) },
          { type: 'image', attachment: { ...value.image, attachmentId: brandString<AttachmentId>(value.image.attachmentId) } },
        ],
      },
      async execute(args: CaptureArgs, exec) {
        const signal = AbortSignal.any([exec.signal, lifecycle, admission.signal])
        signal.throwIfAborted()
        const owner = exec.agent
        if (owner === undefined) throw new ToolContextUnavailableError('windows_capture_window requires a calling agent')
        if (!validHandle(args.windowHandle) || !Number.isInteger(args.processId) || args.processId < 1 || args.processId > 0xffffffff) {
          throw new ToolArgsError(['windowHandle and processId must identify one nonzero Windows window and process'])
        }
        const { attachments, llm } = services(scope)
        const header = owner.session.requestHeader()?.config
        const provider = header?.provider ?? owner.options.provider
        const model = header?.model ?? owner.options.model
        if (provider === undefined || model === undefined) throw new ToolContextUnavailableError('The current image model route could not be resolved')
        const info = await llm.resolveModelInfo(provider, model, signal)
        signal.throwIfAborted()
        if (info.inputModalities?.includes('image') !== true) {
          throw new WindowsDesktopError(`Window capture requires image input; model "${model}" does not declare it.`, 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION')
        }
        const policy = attachments.imageLimits
        if (policy.maxImagesPerMessage < 1 || !policy.mediaTypes.includes('image/png')) {
          throw new WindowsDesktopError('The attachment policy does not accept a PNG capture.', 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION')
        }
        const limits = {
          maxImageBytes: Math.min(config.capture.maxImageBytes, policy.maxImageBytes, policy.maxMessageImageBytes),
          maxImagePixels: Math.min(config.capture.maxImagePixels, policy.maxImagePixels),
          maxDimension: Math.min(config.capture.maxDimension, policy.maxImageDimension),
        }
        if (Object.values(limits).some(value => value < 1)) {
          throw new WindowsDesktopError('The attachment policy has no capacity for a captured image.', 'WINDOWS_DESKTOP_OUTPUT_LIMIT')
        }
        if (args.region !== undefined && (!validRegion({ ...args.region }, limits.maxDimension)
          || args.region.width * args.region.height > limits.maxImagePixels)) {
          throw new ToolArgsError(['region must contain nonnegative integer offsets and positive dimensions within the image limits'])
        }
        const result = await invoke('capture_window', {
          windowHandle: args.windowHandle, processId: args.processId,
          ...(args.region === undefined ? {} : { region: { ...args.region } }), limits,
        }, signal, owner)
        signal.throwIfAborted()
        const captured = decodeCapture(result, args, config, limits)
        const image = await attachments.saveImage({ data: captured.data, mediaType: 'image/png', name: 'window-capture.png' })
        signal.throwIfAborted()
        return {
          windowHandle: captured.windowHandle, processId: captured.processId,
          sourceWidth: captured.sourceWidth, sourceHeight: captured.sourceHeight, region: captured.region, image,
        }
      },
      presentCall: args => ({ card: 'generic', title: 'Capture Windows window', kind: 'read', rawInput: args }),
    }))
  })
}
