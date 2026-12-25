import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId, AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import DeviceControlService, {
  resolveDeviceControlConfig,
  TargetId,
  type DeviceAction,
} from '@deepseek-ai/dsh-device-control'
import SubprocessRuntime, {
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessSpawnSpec,
  type SubprocessTerminalEnvironment,
  type SubprocessTerminalHandle,
} from '@deepseek-ai/dsh-subprocess'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, vi } from 'vitest'
import { resolveDeviceWin32Config } from '../src/config.ts'
import * as DeviceWin32 from '../src/index.ts'
import { WIN32_DEVICE_ID } from '../src/mapping.ts'
import { Win32DeviceProvider } from '../src/provider.ts'
import type { Win32WorkerKind, Win32WorkerPort } from '../src/worker-client.ts'

function makePng(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

const PNG_B64 = makePng(16, 16).toString('base64')

function makeRef(id = 'att-1'): ImageAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(id),
    mediaType: 'image/png',
    bytes: 33,
    width: 16,
    height: 16,
  }
}

function makeWindowList(overrides: Record<string, JsonValue> = {}): Record<string, JsonValue> {
  return {
    windows: [
      {
        windowHandle: '101',
        processId: 42,
        windowClass: 'Notepad',
        title: 'Untitled - Notepad',
        appIdentifier: 'notepad.exe',
        displayAppName: 'notepad',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        dpiScale: 1,
        foreground: true,
        integrityLevel: 'medium',
        ...overrides,
      },
    ],
  }
}

function makeRawSnapshot(opts: {
  snapshotId?: string
  named?: boolean
  state?: string
  password?: boolean
} = {}): Record<string, JsonValue> {
  const named = opts.named ?? true
  return {
    snapshotId: opts.snapshotId ?? 'native-snap-1',
    windowHandle: '101',
    processId: 42,
    truncated: false,
    reasons: [],
    windowBounds: { left: 0, top: 0, width: 800, height: 600 },
    nodes: [
      {
        id: 'el-root', name: 'Root', automationId: '', className: 'Window',
        controlType: 50032, enabled: true, offscreen: false, password: false,
        bounds: { left: 0, top: 0, width: 800, height: 600 }, patterns: ['window'],
      },
      {
        id: 'el-btn', parentId: 'el-root', name: named ? 'Save' : '', automationId: 'save',
        className: 'Button', controlType: 50000, enabled: true, offscreen: false,
        password: opts.password ?? false,
        bounds: { left: 20, top: 30, width: 100, height: 40 },
        patterns: ['invoke', 'value', 'toggle', 'selection', 'expand_collapse', 'scroll'],
        state: opts.state ?? '',
      },
    ],
  }
}

function makeBurst(overrides: Record<string, JsonValue | undefined> = {}): Record<string, JsonValue> {
  const merged: Record<string, JsonValue | undefined> = {
    windowHandle: '101',
    processId: 42,
    sourceWidth: 800,
    sourceHeight: 600,
    layout: 'anchor_with_roi_strip',
    seamContinuity: 'aligned',
    dirtyPct: 12,
    dirtyBoxes: [{ left: 20, top: 30, width: 100, height: 40 }],
    keyframesCaptured: 2,
    keyframesDeduped: 0,
    quiet: true,
    observedMs: 120,
    endHash: '0123456789abcdef',
    anchorWidth: 800,
    anchorHeight: 600,
    pngBase64: PNG_B64,
    ...overrides,
  }
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined),
  )
}

function createFakeWorkers() {
  const calls: { kind: Win32WorkerKind; operation: string; args: Readonly<Record<string, JsonValue>> }[] = []
  type WorkerHandler = (op: string, args: Readonly<Record<string, JsonValue>>, signal: AbortSignal) => Promise<Record<string, JsonValue>>
  const handlers = new Map<Win32WorkerKind, WorkerHandler>()
  const disposes = new Map<Win32WorkerKind, () => Promise<void>>()
  const createWorker = (kind: Win32WorkerKind): Win32WorkerPort => ({
    request: async (operation, args, signal) => {
      calls.push({ kind, operation, args })
      const handler = handlers.get(kind)
      if (handler === undefined) throw new Error(`No handler for ${kind}`)
      return handler(operation, args, signal)
    },
    dispose: async () => {
      const fn = disposes.get(kind)
      if (fn !== undefined) await fn()
    },
  })
  return { calls, handlers, disposes, createWorker }
}

class FakeSubprocess extends SubprocessRuntime {
  constructor(
    ctx: Context,
    private readonly options: { platform: 'posix' | 'windows'; hostNode: boolean },
  ) {
    super(ctx)
  }

  override get supportsHostNodeWorkers(): boolean {
    return this.options.hostNode
  }

  async resolveExecutable(command: string): Promise<string> {
    return command
  }

  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: this.options.platform }
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (!this.options.hostNode) throw new Error('Unexpected real spawn')
    const stdout = {
      listeners: new Map<string, ((data: Buffer) => void)[]>(),
      on(event: string, fn: (data: Buffer) => void) {
        const list = this.listeners.get(event) ?? []
        list.push(fn)
        this.listeners.set(event, list)
        return this
      },
    }
    const stdin = {
      on() { return this },
      write(chunk: string, cb?: (err?: Error | null) => void) {
        const parsed = JSON.parse(chunk.trim()) as { id: string; operation: string }
        const value = parsed.operation === 'uia_capabilities'
          ? { uia: true }
          : parsed.operation === 'capture_capabilities'
            ? { capture: true }
            : parsed.operation === 'list_windows'
              ? makeWindowList()
              : parsed.operation === 'capture_window'
                ? { windowHandle: '101', processId: 42, sourceWidth: 16, sourceHeight: 16, pngBase64: PNG_B64 }
                : parsed.operation === 'capture_burst'
                  ? makeBurst()
                  : parsed.operation === 'uia_snapshot'
                    ? makeRawSnapshot()
                    : { ocr: true }
        const line = Buffer.from(JSON.stringify({ id: parsed.id, ok: true, value }) + '\n')
        for (const fn of stdout.listeners.get('data') ?? []) fn(line)
        cb?.(null)
        return true
      },
    }
    const done = Promise.withResolvers<SubprocessOutcome>()
    void spec
    return {
      stdin: stdin as never,
      stdout: stdout as never,
      stderr: undefined,
      control: undefined,
      collected: {},
      done: done.promise,
      terminate: () => { done.resolve({ exitCode: 0, signal: null }) },
      waitForExit: async () => true,
    }
  }

  async spawnTerminal(): Promise<SubprocessTerminalHandle> {
    throw new Error('Unexpected PTY')
  }
}

describe('Win32DeviceProvider', () => {
  it('probes capabilities and validates target listings', async () => {
    const fakes = createFakeWorkers()
    fakes.handlers.set('uia', async () => ({ uia: true }))
    fakes.handlers.set('capture', async op => op === 'capture_capabilities' ? { capture: true } : { ocr: true })
    fakes.handlers.set('windows', async () => makeWindowList())

    const provider = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ ocr: { enabled: true }, capture: { enabled: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
    })
    await provider.probe(new AbortController().signal)
    const targets = await provider.listTargets(new AbortController().signal)
    expect(targets).toHaveLength(1)
    expect(targets[0]?.targetId).toBe(TargetId('101'))

    fakes.handlers.set('uia', async () => ({ uia: false }))
    await expect(provider.probe(new AbortController().signal)).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    fakes.handlers.set('uia', async () => ({ uia: true }))
    fakes.handlers.set('capture', async () => ({ capture: false }))
    await expect(provider.probe(new AbortController().signal)).rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
    fakes.handlers.set('capture', async op => op === 'capture_capabilities' ? { capture: true } : { ocr: false })
    await expect(provider.probe(new AbortController().signal)).rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    fakes.handlers.set('windows', async () => ({ windows: 'bad' }))
    await expect(provider.listTargets(new AbortController().signal)).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    fakes.handlers.set('windows', async () => ({ windows: ['bad'] }))
    await expect(provider.listTargets(new AbortController().signal)).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    await provider.dispose()
  })

  it('inspects trees with seam continuity and optional empty-tree OCR fallback', async () => {
    const fakes = createFakeWorkers()
    const now = 1_000
    let named = false
    fakes.handlers.set('windows', async () => makeWindowList())
    fakes.handlers.set('uia', async () => makeRawSnapshot({ named }))
    fakes.handlers.set('capture', async () => ({
      windowHandle: '101', processId: 42, sourceWidth: 800, sourceHeight: 600,
      region: { left: 0, top: 0, width: 800, height: 600 },
      language: 'en-US', text: 'OCR', truncated: false,
      words: [{ text: 'OCR', left: 5, top: 5, width: 20, height: 10 }],
    }))

    const provider = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ ocr: { enabled: true, fallbackForEmptyTree: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
      now: () => now,
    })
    await expect(provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('999') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_TARGET_UNAVAILABLE' })

    await provider.listTargets(new AbortController().signal)
    const first = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    expect(first.seamContinuity).toBe('initial')
    expect(first.nodes.some(n => n.source === 'ocr')).toBe(true)

    const second = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    expect(second.seamContinuity).toBe('aligned')

    named = true
    const third = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    expect(third.seamContinuity).toBe('external_drift_detected')
    expect(third.nodes.some(n => n.source === 'ocr')).toBe(false)
    await provider.dispose()
  })

  it('captures screenshots with sensitive mask rects and fails closed on missing store or invalid PNG', async () => {
    const fakes = createFakeWorkers()
    const saveImage = vi.fn(async () => makeRef('cap-1'))
    let attachments: Pick<AttachmentStore, 'saveImage'> | undefined = undefined
    const noCap = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false }, ocr: { enabled: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
    })
    fakes.handlers.set('uia', async () => ({ uia: true }))
    await noCap.probe(new AbortController().signal)
    await noCap.dispose()

    fakes.handlers.set('windows', async () => makeWindowList())
    fakes.handlers.set('uia', async () => makeRawSnapshot({ password: true }))
    fakes.handlers.set('capture', async () => ({
      windowHandle: '101', processId: 42, sourceWidth: 16, sourceHeight: 16, pngBase64: PNG_B64,
    }))

    const disabled = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
    })
    await expect(disabled.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })

    const provider = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => attachments,
      createWorker: fakes.createWorker,
    })
    await expect(provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    attachments = { saveImage }
    await provider.listTargets(new AbortController().signal)
    const captured = await provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    expect(captured.attachment.attachmentId).toBe('cap-1')
    // capture() auto-inspects when lastSnapshot is absent so password fields are always masked.
    expect(captured.maskedRects).toHaveLength(1)
    expect(fakes.calls.some(c => c.operation === 'uia_snapshot')).toBe(true)

    const capturedAgain = await provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    expect(capturedAgain.maskedRects).toHaveLength(1)

    fakes.handlers.set('capture', async () => ({ sourceWidth: 'bad' }))
    await expect(provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })

    fakes.handlers.set('capture', async () => ({
      windowHandle: '101', processId: 42, sourceWidth: 16, sourceHeight: 16, pngBase64: Buffer.from('nope').toString('base64'),
    }))
    await expect(provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    await provider.dispose()
  })

  it('dispatches all 18 DeviceAction variants, enforces opt-in gates, single-use snapshots, and post-action bursts', async () => {
    const fakes = createFakeWorkers()
    let snapSeq = 0
    let now = 1_000
    let state = ''
    let burstReply: Record<string, JsonValue> = makeBurst()
    const saveImage = vi.fn(async () => makeRef(`burst-${snapSeq}`))
    let hasAttachments = true
    fakes.handlers.set('windows', async () => makeWindowList())
    fakes.handlers.set('uia', async (op) => {
      if (op === 'uia_snapshot') return makeRawSnapshot({ snapshotId: `s-${++snapSeq}`, state })
      return { completed: true }
    })
    fakes.handlers.set('input', async () => ({ completed: true }))
    fakes.handlers.set('capture', async () => burstReply)

    const provider = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({
        capture: { enabled: true },
        input: { allowTier2PostClick: true, allowTier3SendInput: true },
        overlay: { enabled: true, theme: 'night' },
      }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => hasAttachments ? { saveImage } : undefined,
      createWorker: fakes.createWorker,
      now: () => now,
    })
    const [target] = await provider.listTargets(new AbortController().signal)
    if (target === undefined) throw new Error('missing target')

    const runAction = async (action: DeviceAction) => {
      const snap = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
      return provider.act({ target, action, snapshotId: snap.snapshotId }, new AbortController().signal)
    }

    await expect(provider.act({ target, action: { type: 'invoke', shortId: '2' }, snapshotId: 'stale' as never }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_STALE_SNAPSHOT' })

    const forgedTarget = { ...target, win32: { ...target.win32!, processId: 9999 } }
    const forgedSnap = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(provider.act({ target: forgedTarget, action: { type: 'invoke', shortId: '2' }, snapshotId: forgedSnap.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })

    // capture() re-inspects when an existing snapshot has expired.
    now += 60_000
    await provider.capture({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    // observeShadow() also updates prevEndHash when capture returns a valid 16-hex endHash.
    await provider.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    // observeShadow() auto-inspects when snapshot has expired.
    now += 60_000
    await provider.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    // observeShadow() ignores malformed endHash without throwing.
    burstReply = makeBurst({ endHash: 'not-hex' })
    await provider.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    burstReply = makeBurst()

    const actions: DeviceAction[] = [
      { type: 'invoke', shortId: '2' },
      { type: 'set_value', shortId: '2', value: 'hello' },
      { type: 'toggle', shortId: '2' },
      { type: 'select', shortId: '2' },
      { type: 'select', shortId: '2', itemShortId: '2' },
      { type: 'expand_collapse', shortId: '2' },
      { type: 'scroll', shortId: '2', direction: 'down', amount: 3 },
      { type: 'scroll', shortId: '2', direction: 'up', amount: 10 },
      { type: 'window_op', op: 'restore' },
      { type: 'post_click', shortId: '2' },
      { type: 'pointer_click', point: [500, 500], button: 'left' },
      { type: 'pointer_drag', from: [10, 10], to: [200, 200], button: 'left' },
      { type: 'pointer_scroll', point: [100, 100], direction: 'right', amount: 2 },
      { type: 'key_combo', keys: ['ctrl', 's'] },
      { type: 'type_text', text: 'abc' },
    ]
    for (const action of actions) {
      const outcome = await runAction(action)
      expect(outcome.postSnapshot.snapshotId).toMatch(/^s-/)
    }
    state = 'expanded'
    expect((await runAction({ type: 'expand_collapse', shortId: '2' })).detail).toContain('Collapsed')

    burstReply = makeBurst({ layout: 'roi_strip_only', seamContinuity: 'initial', dirtyPct: Number.NaN, observedMs: Number.NaN, quiet: false, endHash: 'bad' })
    expect((await runAction({ type: 'invoke', shortId: '2' })).visual.segments[0]?.layout).toBe('roi_strip_only')
    burstReply = makeBurst({ layout: 'static', dirtyPct: 0, dirtyBoxes: [], pngBase64: undefined })
    expect((await runAction({ type: 'invoke', shortId: '2' })).visual.segments[0]?.layout).toBe('static')
    burstReply = makeBurst({ layout: 'anchor_with_transition_strip' })
    expect((await runAction({ type: 'invoke', shortId: '2' })).visual.segments[0]?.layout).toBe('anchor_with_transition_strip')

    for (const unsupported of [
      { type: 'touch_tap', point: [10, 10] },
      { type: 'touch_swipe', from: [0, 0], to: [10, 10], durationMs: 100 },
      { type: 'touch_long_press', point: [10, 10] },
      { type: 'device_key', key: 'back' },
      { type: 'launch_app', packageName: 'com.example' },
    ] as const) {
      await expect(runAction(unsupported)).rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })
    }

    await expect(runAction({ type: 'invoke', shortId: '999' })).rejects.toMatchObject({ code: 'DEVICE_STALE_SNAPSHOT' })
    await expect(runAction({ type: 'post_click', shortId: '999' })).rejects.toMatchObject({ code: 'DEVICE_STALE_SNAPSHOT' })

    const noTier = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false }, input: { allowTier2PostClick: false, allowTier3SendInput: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
      now: () => now,
    })
    await noTier.listTargets(new AbortController().signal)
    const s2 = await noTier.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(noTier.act({ target, action: { type: 'post_click', shortId: '2' }, snapshotId: s2.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })
    const s3 = await noTier.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(noTier.act({ target, action: { type: 'pointer_click', point: [1, 1], button: 'left' }, snapshotId: s3.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })
    const s4 = await noTier.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    const noCapOutcome = await noTier.act({ target, action: { type: 'invoke', shortId: '2' }, snapshotId: s4.snapshotId }, new AbortController().signal)
    expect(noCapOutcome.visual.segments).toEqual([])
    expect(noCapOutcome.postSnapshot.seamContinuity).toBe('aligned')

    const customSom = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({ feedback: { somMaxBadges: 64 } }),
      getAttachments: () => ({ saveImage }),
      createWorker: fakes.createWorker,
      now: () => now,
    })
    await customSom.listTargets(new AbortController().signal)
    const somSnap = await customSom.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await customSom.act({ target, action: { type: 'invoke', shortId: '2' }, snapshotId: somSnap.snapshotId }, new AbortController().signal)
    const burstCall = [...fakes.calls].reverse().find(c => c.operation === 'capture_burst')
    expect(burstCall?.args.somMaxBadges).toBe(64)
    await customSom.dispose()

    burstReply = makeBurst({ layout: 'bogus' })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst({ seamContinuity: 'bogus' })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst({ dirtyBoxes: 'bogus' })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst({ dirtyBoxes: [{}] })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst({ pngBase64: undefined })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst({ pngBase64: Buffer.from('bad').toString('base64') })
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_PROTOCOL_ERROR' })
    burstReply = makeBurst()
    hasAttachments = false
    await expect(runAction({ type: 'invoke', shortId: '2' })).rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })

    now += 60_000
    await expect(provider.act({ target, action: { type: 'invoke', shortId: '2' }, snapshotId: `s-${snapSeq}` as never }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_STALE_SNAPSHOT' })
    await provider.dispose()
    await noTier.dispose()
  })

  it('supports observeShadow, interrupt, missing win32 metadata, and dispose AggregateError', async () => {
    const fakes = createFakeWorkers()
    fakes.handlers.set('windows', async () => makeWindowList())
    fakes.handlers.set('capture', async () => makeBurst({ dirtyPct: 5, seamContinuity: 'aligned' }))
    fakes.handlers.set('uia', async () => makeRawSnapshot())
    fakes.handlers.set('input', async (_op, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
      }, { once: true })
    }))
    fakes.disposes.set('uia', async () => { throw new Error('uia stuck') })
    fakes.disposes.set('capture', async () => Promise.reject('cap stuck'))

    const provider = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: true }, input: { allowTier3SendInput: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
    })
    const [target] = await provider.listTargets(new AbortController().signal)
    if (target === undefined) throw new Error('missing target')
    const targetRef = { deviceId: WIN32_DEVICE_ID, targetId: target.targetId }
    expect((await provider.observeShadow(targetRef, new AbortController().signal)).dirtyPct).toBe(5)
    expect(fakes.calls.some(c => c.operation === 'uia_snapshot')).toBe(true)

    const snap = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    const pending = provider.act({ target, action: { type: 'type_text', text: 'slow' }, snapshotId: snap.snapshotId }, new AbortController().signal)
    provider.interrupt('')
    await expect(pending).rejects.toMatchObject({ code: 'DEVICE_INTERRUPTED_BY_USER' })

    // Concurrent Tier-3 actions are all aborted when interrupt() fires.
    const snapA = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    const pendingA = provider.act({ target, action: { type: 'type_text', text: 'first' }, snapshotId: snapA.snapshotId }, new AbortController().signal)
    const snapB = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    const pendingB = provider.act({ target, action: { type: 'type_text', text: 'second' }, snapshotId: snapB.snapshotId }, new AbortController().signal)
    provider.interrupt('stop all')
    await expect(pendingA).rejects.toMatchObject({ code: 'DEVICE_INTERRUPTED_BY_USER' })
    await expect(pendingB).rejects.toMatchObject({ code: 'DEVICE_INTERRUPTED_BY_USER' })

    const noMetaWin = { ...target, win32: { ...target.win32!, windowHandle: '999' } }
    const sHandle = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(provider.act({ target: noMetaWin, action: { type: 'invoke', shortId: '2' }, snapshotId: sHandle.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })
    const sClass = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(provider.act({ target: { ...target, win32: { ...target.win32!, windowClass: 'Other' } }, action: { type: 'invoke', shortId: '2' }, snapshotId: sClass.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })
    const sApp = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(provider.act({ target: { ...target, appIdentifier: 'other.exe' }, action: { type: 'invoke', shortId: '2' }, snapshotId: sApp.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })

    const { win32: _removed, ...noMetaTarget } = target
    const snap2 = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await expect(provider.act({ target: noMetaTarget, action: { type: 'invoke', shortId: '2' }, snapshotId: snap2.snapshotId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_INVALID_ARGS' })

    fakes.handlers.set('capture', async () => makeBurst({ dirtyPct: Number.NaN, seamContinuity: 'aligned' }))
    fakes.handlers.set('uia', async () => makeRawSnapshot({ password: true }))
    const pwdSnap = await provider.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    expect((await provider.observeShadow(targetRef, new AbortController().signal)).dirtyPct).toBe(0)
    const hasAtt = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: true } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => ({ saveImage: vi.fn(async () => makeRef('m-1')) }),
      createWorker: fakes.createWorker,
    })
    await hasAtt.listTargets(new AbortController().signal)
    await hasAtt.inspectTree(targetRef, new AbortController().signal)
    fakes.handlers.set('uia', async () => makeRawSnapshot({ password: true, named: false }))
    await hasAtt.act({ target, action: { type: 'invoke', shortId: '2' }, snapshotId: pwdSnap.snapshotId }, new AbortController().signal)
    expect((await hasAtt.observeShadow(targetRef, new AbortController().signal)).dirtyPct).toBe(0)
    fakes.handlers.set('uia', async () => ({
      snapshotId: 'empty', windowHandle: '101', processId: 42, truncated: false, reasons: [],
      windowBounds: { left: 0, top: 0, width: 800, height: 600 }, nodes: [],
    }))
    const emptySnap = await hasAtt.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await hasAtt.act({ target, action: { type: 'window_op', op: 'focus' }, snapshotId: emptySnap.snapshotId }, new AbortController().signal)
    await expect(hasAtt.dispose()).rejects.toBeInstanceOf(AggregateError)

    const noOverlay = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false }, input: { allowTier3SendInput: true }, overlay: { enabled: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: fakes.createWorker,
    })
    fakes.handlers.set('input', async () => ({ completed: true }))
    await noOverlay.listTargets(new AbortController().signal)
    const sn = await noOverlay.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    await noOverlay.act({ target, action: { type: 'key_combo', keys: ['a'] }, snapshotId: sn.snapshotId }, new AbortController().signal)
    await expect(noOverlay.dispose()).rejects.toBeInstanceOf(AggregateError)

    const uiaOnly = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: createFakeWorkers().createWorker,
    })
    const uiaFakes = createFakeWorkers()
    uiaFakes.handlers.set('windows', async () => makeWindowList())
    uiaFakes.handlers.set('uia', async () => makeRawSnapshot())
    const uiaShadow = new Win32DeviceProvider({
      config: resolveDeviceWin32Config({ capture: { enabled: false } }),
      getGatewayConfig: () => resolveDeviceControlConfig({}),
      getAttachments: () => undefined,
      createWorker: uiaFakes.createWorker,
    })
    await uiaShadow.listTargets(new AbortController().signal)
    expect((await uiaShadow.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)).seamContinuity).toBe('initial')
    await uiaShadow.inspectTree({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)
    expect((await uiaShadow.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)).seamContinuity).toBe('aligned')
    uiaFakes.handlers.set('uia', async () => makeRawSnapshot({ named: false }))
    expect((await uiaShadow.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)).seamContinuity).toBe('external_drift_detected')
    // observeShadow updates lastHash, so a repeated unchanged snapshot is now aligned.
    expect((await uiaShadow.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: target.targetId }, new AbortController().signal)).seamContinuity).toBe('aligned')

    await expect(provider.dispose()).rejects.toBeInstanceOf(AggregateError)
    await uiaShadow.dispose()
    await uiaOnly.dispose()
  })

  it('skips registration off Windows and fails loud without host-local Node workers on Windows', async () => {
    const posixCtx = new Context()
    await posixCtx.plugin(DeviceControlService)
    await posixCtx.plugin(FakeSubprocess, { platform: 'posix', hostNode: false })
    await posixCtx.plugin(DeviceWin32, {})
    expect(posixCtx.deviceControl.listDevices()).toEqual([])
    await posixCtx.fiber.dispose()

    const winNoWorkers = new Context()
    await winNoWorkers.plugin(DeviceControlService)
    await winNoWorkers.plugin(FakeSubprocess, { platform: 'windows', hostNode: false })
    await expect(winNoWorkers.plugin(DeviceWin32, {})).rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
    await winNoWorkers.fiber.dispose()

    const winCtx = new Context()
    await winCtx.plugin(DeviceControlService)
    await winCtx.plugin(FakeSubprocess, { platform: 'windows', hostNode: true })
    await winCtx.plugin(DeviceWin32, { desktopDrive: true })
    expect(winCtx.deviceControl.listDevices()).toHaveLength(1)
    expect(winCtx.deviceControl.config.enableMutations).toBe(false)
    await winCtx.deviceControl.listTargets(WIN32_DEVICE_ID, new AbortController().signal)
    await winCtx.deviceControl.inspect({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    await winCtx.deviceControl.observeShadow({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal)
    await expect(winCtx.deviceControl.capture({ deviceId: WIN32_DEVICE_ID, targetId: TargetId('101') }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'DEVICE_UNAVAILABLE' })
    await winCtx.fiber.dispose()

    const winNoDrive = new Context()
    await winNoDrive.plugin(DeviceControlService)
    await winNoDrive.plugin(FakeSubprocess, { platform: 'windows', hostNode: true })
    await winNoDrive.plugin(DeviceWin32, { desktopDrive: false })
    expect(winNoDrive.deviceControl.listDevices()).toHaveLength(1)
    await winNoDrive.fiber.dispose()
  })
})
