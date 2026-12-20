/** Image admission and explicit target validation through the real desktop tool pipeline. */
import { Context } from '@deepseek-ai/cordis'
import AttachmentStore, { type AttachmentId, type ImageAttachmentRef, type SaveImageAttachment, type StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { registerCaptureTools } from '../src/capture-tools.ts'
import { resolveDesktopConfig } from '../src/config.ts'
import type { DesktopInvoke } from '../src/types.ts'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAEElEQVR4nGP4z8AAQQxYWACPjgj4kWPEuQAAAABJRU5ErkJggg=='
const TARGET = { windowHandle: '0x65', processId: 42 }
const FRAME = { ...TARGET, sourceWidth: 3, sourceHeight: 3, region: { left: 0, top: 0, width: 3, height: 3 }, pngBase64: PNG }

class CaptureStore extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 1_024, maxImagesPerMessage: 1, maxMessageImageBytes: 512,
    maxImagePixels: 100, maxImageDimension: 20, mediaTypes: ['image/png'] as const,
  }
  readonly saved: SaveImageAttachment[] = []
  readonly ref: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>('sha256:' + 'a'.repeat(64)), mediaType: 'image/webp',
    bytes: 30, width: 1, height: 1, originalDimensions: { width: 3, height: 3 },
  }
  validateImage(): Promise<void> { return Promise.resolve() }
  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.saved.push(input)
    return Promise.resolve(this.ref)
  }
  readImage(): Promise<StoredImageAttachment> { throw new Error('Capture unit tests do not read images') }
}

afterEach(() => vi.restoreAllMocks())

async function fixture(attachments = true, enabled = true) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const attachmentPlugin = attachments ? await ctx.plugin(CaptureStore) : undefined
  const store = ctx.get('attachments')
  const model = vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
    provider: 'capture-test', id: 'vision', name: 'Vision', inputModalities: ['text', 'image'],
  })
  const agent = await harness.create(brandString<SessionId>('capture-tool-test'), { provider: 'capture-test', model: 'vision' })
  agent.session.append('turn/start', { turn: 1 })
  const invoke = vi.fn<DesktopInvoke>().mockResolvedValue(FRAME)
  const lifecycle = new AbortController()
  const approvals: string[] = []
  ctx.on('session/event', (_session, event) => { if (event.type === 'approval/asked') approvals.push(event.type) })
  const plugin = await ctx.plugin({
    name: 'capture-test-tools', inject: ['tools'],
    apply(inner: Context) {
      inner.effect(() => () => { lifecycle.abort() })
      registerCaptureTools(inner, resolveDesktopConfig({ capture: { enabled } }), invoke, lifecycle.signal)
    },
  })
  const call = (args: Record<string, JsonValue> = TARGET, signal = new AbortController().signal) => executeToolFixture(ctx, {
    agent, name: 'windows_capture_window', arguments: args, signal, callId: brandString<ToolCallId>('capture-tool-call'),
  })
  return { ctx, agent, store: store instanceof CaptureStore ? store : undefined, model, invoke, plugin, attachmentPlugin, call, approvals }
}

describe('window capture image admission', () => {
  it('returns only durable image references while preserving source and normalized dimensions', async () => {
    const f = await fixture()
    const result = await f.call()
    expect(result).toMatchObject({
      isError: false,
      value: { ...TARGET, sourceWidth: 3, sourceHeight: 3, region: FRAME.region, image: f.store?.ref },
      content: [{ type: 'text' }, { type: 'image', attachment: f.store?.ref }],
    })
    expect(JSON.stringify(result)).not.toContain(PNG)
    expect(JSON.stringify(result)).not.toContain('pngBase64')
    expect(f.store?.saved).toEqual([{ data: Buffer.from(PNG, 'base64'), mediaType: 'image/png', name: 'window-capture.png' }])
    expect(f.invoke).toHaveBeenCalledWith('capture_window', {
      ...TARGET, limits: { maxImageBytes: 512, maxImagePixels: 100, maxDimension: 20 },
    }, expect.any(AbortSignal), f.agent)
    expect(f.model).toHaveBeenCalledWith('capture-test', 'vision', expect.any(AbortSignal))
    expect(f.approvals).toEqual([])
  })

  it.each([undefined, ['text'] as const])('refuses a route without positive image capability: %j', async (modalities) => {
    const f = await fixture()
    f.model.mockResolvedValue({ provider: 'capture-test', id: 'vision', name: 'Text', ...modalities === undefined ? {} : { inputModalities: [...modalities] } })
    expect(await f.call()).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' } } })
    expect(f.invoke).not.toHaveBeenCalled()
    expect(f.store?.saved).toEqual([])
  })

  it('checks the attachment policy before acquiring a frame', async () => {
    const f = await fixture()
    if (f.store === undefined) throw new Error('Missing attachment fixture')
    f.store.imageLimits.maxImagesPerMessage = 0
    expect(await f.call()).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' } } })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('rejects capture without its attachment service', async () => {
    await expect(fixture(false)).rejects.toMatchObject({ code: 'WINDOWS_DESKTOP_UNAVAILABLE' })
  })

  it.each([
    { windowHandle: '0', processId: 42 }, { windowHandle: '18446744073709551616', processId: 42 },
    { windowHandle: '101\n', processId: 42 }, { windowHandle: 'not-a-handle', processId: 42 },
    { windowHandle: '101', processId: 0 }, { windowHandle: '101', processId: 0x100000000 },
    { ...TARGET, region: { left: -1, top: 0, width: 1, height: 1 } },
    { ...TARGET, region: { left: 0, top: 0, width: 0, height: 1 } },
    { ...TARGET, region: { left: 0, top: 0, width: 11, height: 10 } },
  ])('refuses invalid targets or regions before native capture: %j', async (args) => {
    const f = await fixture()
    expect(await f.call(args)).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each([
    { processId: 43 }, { windowHandle: '102' }, { sourceWidth: 0 },
    { region: { left: 1, top: 1, width: 3, height: 3 } },
    { region: { left: 0, top: 0, width: 1, height: 1 } },
    { pngBase64: PNG + '\n' }, { pngBase64: 'invalid' },
  ])('refuses inconsistent worker metadata before image storage: %j', async (change) => {
    const f = await fixture()
    f.invoke.mockResolvedValue({ ...FRAME, ...change })
    expect(await f.call()).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_PROTOCOL_ERROR' } } })
    expect(f.store?.saved).toEqual([])
  })

  it('bounds decoded PNG bytes independently from the worker frame limit', async () => {
    const f = await fixture()
    f.invoke.mockResolvedValue({ ...FRAME, pngBase64: Buffer.alloc(513).toString('base64') })
    expect(await f.call()).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } } })
    expect(f.store?.saved).toEqual([])
  })

  it('does not save a capture after cancellation or plugin unload', async () => {
    const f = await fixture()
    const controller = new AbortController()
    f.invoke.mockImplementation(() => { controller.abort(); return Promise.resolve(FRAME) })
    expect(await f.call(TARGET, controller.signal)).toMatchObject({ isError: true })
    expect(f.store?.saved).toEqual([])
    await f.plugin.dispose()
    expect(f.ctx.tools.get('windows_capture_window')).toBeUndefined()
  })

  it('cancels pending captures when image services unload and uses a new admission lifetime on reload', async () => {
    const f = await fixture()
    const dispatched = Promise.withResolvers<undefined>()
    f.invoke.mockImplementation((_operation, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new Error('Image admission was aborted'))
      }, { once: true })
      dispatched.resolve(undefined)
    }))
    const pending = f.call()
    await dispatched.promise
    await f.attachmentPlugin?.dispose()
    expect(await pending).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_UNAVAILABLE' } } })
    expect(f.store?.saved).toEqual([])
    expect(f.ctx.tools.get('windows_capture_window')).toBeUndefined()

    await f.ctx.plugin(CaptureStore)
    expect(f.ctx.tools.get('windows_capture_window')).toBeDefined()
    f.invoke.mockResolvedValue(FRAME)
    expect(await f.call()).toMatchObject({ isError: false })
    expect(f.store?.saved).toEqual([])
  })

  it('awaits storage settlement but does not publish an image if cancellation arrives during storage', async () => {
    const f = await fixture()
    const store = f.store
    if (store === undefined) throw new Error('Missing attachment fixture')
    const storing = Promise.withResolvers<undefined>()
    const saved = Promise.withResolvers<ImageAttachmentRef>()
    vi.spyOn(store, 'saveImage').mockImplementation((input) => {
      store.saved.push(input)
      storing.resolve(undefined)
      return saved.promise
    })
    const controller = new AbortController()
    const pending = f.call(TARGET, controller.signal)
    await storing.promise
    controller.abort(new Error('Capture cancelled during image storage'))
    saved.resolve(store.ref)
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content.some(item => item.type === 'image')).toBe(false)
    expect(store.saved).toHaveLength(1)
  })

  it('keeps capture disabled by default without requiring attachment services', async () => {
    const f = await fixture(false, false)
    expect(f.ctx.tools.getAll()).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })
})
