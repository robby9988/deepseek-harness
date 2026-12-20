/** Text-only window recognition; capture bytes never enter the model-facing response. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { DesktopConfig, DesktopInvoke } from './types.ts'

/**
 * Register local OCR of an explicitly selected window or pixel region.
 * @param ctx - scoped tool registry.
 * @param config - validated OCR and native capture limits.
 * @param invoke - managed Agent-owned native dispatch.
 * @param lifecycle - connector cancellation, checked before and after recognition.
 */
export function registerOcrTools(ctx: Context, config: DesktopConfig, invoke: DesktopInvoke, lifecycle: AbortSignal): void {
  if (!config.ocr.enabled) return
  ctx.tools.register(defineTool({
    name: 'windows_ocr_window',
    description: 'Read text from one explicitly identified Windows window using local OCR. Use this when its UI Automation tree lacks the required text. An optional region selects window-relative physical pixels. Returns text and word rectangles without sending a screenshot; installed Windows OCR language support and package identity are required.',
    presentCall: args => ({ card: 'generic', title: 'Read Windows text', kind: 'read', rawInput: args }),
    parameters: {
      windowHandle: { type: 'string', required: true, description: 'Nonzero HWND from a desktop query or UI Automation snapshot, as a decimal or hexadecimal string.' },
      processId: { type: 'integer', required: true, description: 'The process id owning the selected window.' },
      region: { type: 'object', additionalProperties: false, description: 'Optional crop inside the selected window, in physical pixels.', properties: {
        left: { type: 'integer', required: true }, top: { type: 'integer', required: true },
        width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
      } },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: object, value: Record<string, JsonValue>) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args: {
      windowHandle: string
      processId: number
      region?: { left: number; top: number; width: number; height: number }
    }, exec) {
      const signal = AbortSignal.any([exec.signal, lifecycle])
      signal.throwIfAborted()
      if (exec.agent === undefined) throw new ToolContextUnavailableError('windows_ocr_window requires a calling agent')
      if (!/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(args.windowHandle)
        || BigInt(args.windowHandle) < 1n || BigInt(args.windowHandle) > 0xffffffffffffffffn
        || !Number.isSafeInteger(args.processId) || args.processId < 1 || args.processId > 0xffffffff) {
        throw new ToolArgsError(['windowHandle and processId must identify one nonzero window and process'])
      }
      if (args.region !== undefined && Object.entries(args.region).some(([key, value]) =>
        !Number.isSafeInteger(value) || value < (key === 'left' || key === 'top' ? 0 : 1) || value > config.capture.maxDimension)) {
        throw new ToolArgsError(['region must contain bounded nonnegative offsets and positive dimensions'])
      }
      const result = await invoke('ocr_window', { windowHandle: args.windowHandle, processId: args.processId,
        ...(args.region === undefined ? {} : { region: { ...args.region } }) }, signal, exec.agent)
      signal.throwIfAborted()
      return result
    },
  }))
}
