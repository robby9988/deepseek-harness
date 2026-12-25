// @vitest-environment jsdom
import { useState } from 'react'
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ApprovalCardInput, ApprovalDecision, ApprovalPresentationRequest } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { StartedToolCall, ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ToolCallOwnerProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import { DeviceApprovalPanel, type DeviceApprovalComposerProps, type DeviceApprovalMatch } from '../src/client/DeviceApprovalPanel.tsx'
import { DeviceToolRow, type DeviceToolRowProps } from '../src/client/DeviceToolRow.tsx'
import { deviceToolModel, parseDeviceApprovalCopy } from '../src/client/device-model.ts'
import { apply, inject } from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'

const tZh: DeviceToolRowProps['t'] = makeTranslate(zh, commonZh)
const tEn: DeviceToolRowProps['t'] = makeTranslate(en, commonZh)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const VALID_IMAGE = {
  attachmentId: 'att-1' as AttachmentId,
  mediaType: 'image/png' as const,
  bytes: 4096,
  width: 640,
  height: 360,
  name: 'capture.png',
  originalDimensions: { width: 1280, height: 720 },
}

const MINIMAL_IMAGE = {
  attachmentId: 'att-2' as AttachmentId,
  mediaType: 'image/png' as const,
  bytes: 2048,
  width: 320,
  height: 180,
}

function settled(toolName: string, over: Partial<ToolResultNode> = {}): ToolResultNode {
  const call = over.call === undefined ? { name: toolName, argsRaw: '{}' } : over.call
  return {
    kind: 'tool-result',
    seq: 4,
    time: 4_000,
    callId: `call-${toolName}`,
    name: call?.name ?? '',
    args: call === null ? PartialArguments.EMPTY : PartialArguments.fromText(call.argsRaw),
    call,
    callTime: 3_000,
    content: [{ type: 'text', text: '<action_feedback tier="L0" />' }],
    isError: false,
    subCalls: [],
    ...over,
  }
}

function running(toolName: string, argsRaw = '{}'): StartedToolCall {
  return {
    phase: 'start',
    args: PartialArguments.fromText(argsRaw),
    callId: `call-${toolName}`,
    name: toolName,
    argsRaw,
    turn: 1,
    step: 1,
    time: 3_000,
    subCalls: [],
  }
}

function StatefulRow({
  toolName,
  block,
  inspect,
  renderFactorySlot = vi.fn(() => <div data-testid="mock-gallery" />),
  t = tZh,
}: {
  toolName: string
  block: DeviceToolRowProps['block']
  inspect?: () => void
  renderFactorySlot?: DeviceToolRowProps['renderFactorySlot']
  t?: DeviceToolRowProps['t']
}) {
  const [expanded, setExpanded] = useState(false)
  const owner: ToolCallOwnerProps = {
    callId: block.callId,
    toolName,
    ...('kind' in block
      ? { phase: 'result' as const, block }
      : block.phase === 'preparing'
        ? { phase: 'preparing' as const, block }
        : { phase: 'start' as const, block }),
    useDisclosure: () => ({ expanded, setExpanded, toggle: () => { setExpanded(v => !v) } }),
    loadImage: vi.fn<ToolCallOwnerProps['loadImage']>(),
    openFile: vi.fn(),
    inspect,
  }
  return <DeviceToolRow {...({ ...owner, renderFactorySlot, t } as DeviceToolRowProps)} />
}

describe('device-model pure derivation', () => {
  it('summarizes all action shapes without echoing set_value or type_text secrets', () => {
    const cases: Array<[Record<string, unknown>, string, string | null]> = [
      [{ action: { type: 'set_value', shortId: 'n4', value: 'SuperSecretPassword!' } }, 'set_value #n4', 'SuperSecretPassword!'],
      [{ action: { type: 'type_text', text: 'OTP-998877' } }, 'type_text', 'OTP-998877'],
      [{ action: { type: 'window_op', op: 'close' } }, 'window_op:close', null],
      [{ action: { type: 'key_combo', keys: ['Ctrl', 'S'] } }, 'key_combo Ctrl+S', null],
      [{ action: { type: 'pointer_click', point: [120, 480], button: 'left' } }, 'pointer_click (120, 480)', null],
      [{ action: { type: 'launch_app', packageName: 'com.example.app' } }, 'launch_app com.example.app', null],
      [{ action: { type: 'device_key', key: 'home' } }, 'device_key home', null],
      [{ action: { type: 'pointer_drag', from: [0, 0], to: [10, 10], button: 'left' } }, 'pointer_drag', null],
      [{ action: { type: '' }, deviceId: 'win32:local' }, 'win32:local', null],
      [{ action: 'not-an-object', targetId: 'hwnd:123' }, 'hwnd:123', null],
    ]
    for (const [args, expected, forbidden] of cases) {
      const model = deviceToolModel('device_act', running('device_act', JSON.stringify(args)))
      expect(model.summary).toBe(expected)
      if (forbidden !== null) expect(model.summary).not.toContain(forbidden)
    }

    expect(deviceToolModel('device_act', running('device_act', '{"action":')).summary).toBeNull()
    expect(deviceToolModel('device_act', running('device_act', '"scalar"')).summary).toBeNull()
    expect(deviceToolModel('device_act', running('device_act', '   ')).summary).toBeNull()
    expect(deviceToolModel('device_act', running('device_act', JSON.stringify({ action: { type: 'key_combo', keys: [] } }))).summary).toBe('key_combo')
    expect(deviceToolModel('device_act', running('device_act', JSON.stringify({ action: { type: 'pointer_click', point: ['x', 1] } }))).summary).toBe('pointer_click')
  })

  it('validates durable image attachments defensively and drops malformed blocks', () => {
    const model = deviceToolModel('device_capture', settled('device_capture', {
      content: [
        { type: 'image', attachment: VALID_IMAGE },
        { type: 'image', attachment: MINIMAL_IMAGE },
        { type: 'image', attachment: 'bad' as never },
        { type: 'image', attachment: { ...VALID_IMAGE, mediaType: 'image/bmp' } as never },
        { type: 'image', attachment: { ...VALID_IMAGE, bytes: 0 } },
        { type: 'image', attachment: { ...VALID_IMAGE, name: 42 } as never },
        { type: 'image', attachment: { ...VALID_IMAGE, originalDimensions: 'bad' } as never },
        { type: 'image', attachment: { ...VALID_IMAGE, originalDimensions: { width: -1, height: 10 } } },
        { type: 'reasoning', text: 'extra note' },
        { type: 'text', text: '' },
      ],
    }))
    expect(model.images).toHaveLength(2)
    expect(model.outputText).toContain('"type": "reasoning"')
  })

  it('parses four-part numbered displayReason and declines malformed text', () => {
    const valid = [
      '1. App: Notepad — window "Draft.txt" (notepad.exe)',
      '2. Enter [redacted secret] into the input "Password"',
      '3. The control is a password field (rule: sensitive-control).',
      '4. Background semantic control through the accessibility tree.',
    ].join('\n')
    expect(parseDeviceApprovalCopy(valid)).toEqual({
      appSummary: 'App: Notepad — window "Draft.txt" (notepad.exe)',
      actionSummary: 'Enter [redacted secret] into the input "Password"',
      reasonSummary: 'The control is a password field (rule: sensitive-control).',
      controlModeSummary: 'Background semantic control through the accessibility tree.',
    })
    expect(parseDeviceApprovalCopy('Too short')).toBeNull()
    expect(parseDeviceApprovalCopy('1. A\n2. B\nX. C\n4. D')).toBeNull()
    expect(parseDeviceApprovalCopy('1. A\n2. \n3. C\n4. D')).toBeNull()
  })
})

describe('DeviceToolRow', () => {
  it('renders preparing stage for all four tools without disclosure', () => {
    for (const toolName of ['device_list', 'device_inspect', 'device_capture', 'device_act', 'device_unknown']) {
      const view = render(<StatefulRow toolName={toolName} block={{
        phase: 'preparing', args: PartialArguments.EMPTY, callId: 'c1', name: toolName, turn: 1, step: 1, time: 1, subCalls: [],
      }} />)
      expect(view.getByText('准备执行设备操控')).toBeTruthy()
      expect(view.queryByRole('button')).toBeNull()
      cleanup()
    }
  })

  it('renders settled device_act with tier/risk tags, metadata, redacted image gallery, XML, and inspect action', () => {
    const inspect = vi.fn()
    const renderFactorySlot = vi.fn(() => <div data-testid="gallery-slot" />)
    const block = settled('device_act', {
      call: { name: 'device_act', argsRaw: JSON.stringify({ deviceId: 'win32:local', targetId: 'hwnd:1', action: { type: 'pointer_click', point: [100, 200], button: 'left' } }) },
      content: [
        { type: 'text', text: '<action_feedback tier="L2" />' },
        { type: 'image', attachment: VALID_IMAGE },
      ],
      meta: {
        tier: 'L2',
        changedCount: 3,
        displayAppName: 'Notepad',
        title: 'notes.txt',
        audit: {
          appIdentifier: 'notepad.exe',
          controlMode: 'foreground-input',
          riskLevel: 'L2-high-risk',
          riskRuleId: 'tier3-foreground-input',
        },
      },
    })
    render(<StatefulRow toolName="device_act" block={block} inspect={inspect} renderFactorySlot={renderFactorySlot} />)
    expect(screen.getByText('L2 融合片段')).toBeTruthy()
    expect(screen.getByText('高危审批')).toBeTruthy()
    const row = screen.getByRole('button')
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(row, { key: 'Escape' })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('前台物理接管')).toBeTruthy()
    expect(screen.getByText('tier3-foreground-input')).toBeTruthy()
    expect(screen.getByText('变更 3 处')).toBeTruthy()
    expect(screen.getByTestId('gallery-slot')).toBeTruthy()
    expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', expect.objectContaining({
      align: 'start',
      compact: true,
      images: [{ attachment: VALID_IMAGE }],
    }))
    expect(screen.getByLabelText('结构化输出').textContent).toContain('<action_feedback tier="L2" />')
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(inspect).toHaveBeenCalledOnce()
    fireEvent.keyDown(row, { key: ' ' })
    expect(row.getAttribute('aria-expanded')).toBe('false')
  })

  it('renders device_inspect drift/truncation, device_capture dimensions/masks, and device_list defaults', () => {
    render(<StatefulRow toolName="device_inspect" block={settled('device_inspect', {
      meta: {
        displayAppName: 'Explorer',
        seamContinuity: 'external_drift_detected',
        nodeCount: 42,
        truncated: true,
      },
    })} />)
    expect(screen.getByText('外部漂移')).toBeTruthy()
    expect(screen.getByText('42 节点')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('已截断')).toBeTruthy()
    cleanup()

    render(<StatefulRow toolName="device_capture" block={settled('device_capture', {
      meta: {
        title: 'Settings',
        width: 1920,
        height: 1080,
        maskedCount: 2,
      },
      content: [{ type: 'image', attachment: VALID_IMAGE }],
    })} />)
    expect(screen.getByText('脱敏 2 处')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('1920×1080')).toBeTruthy()
    cleanup()

    render(<StatefulRow toolName="device_list" block={running('device_list', '{}')} />)
    expect(screen.getByText('已注册设备')).toBeTruthy()
    expect(screen.getByText('正在执行设备操控')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders error, stopped, and empty non-expandable rows cleanly', () => {
    render(<StatefulRow toolName="device_act" block={settled('device_act', {
      content: [{ type: 'text', text: 'First error line\nSecond detail line' }],
      isError: true,
    })} />)
    expect(screen.getByText('First error line')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByLabelText('错误详情').textContent).toContain('Second detail line')
    cleanup()

    render(<StatefulRow toolName="device_act" block={settled('device_act', {
      content: [],
      isError: true,
      error: { name: 'DeviceControlError', code: 'DEVICE_UIPI_BLOCKED' },
    })} />)
    expect(screen.getByText('设备操控失败')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    const errSection = screen.getByLabelText('错误详情')
    expect(errSection.textContent).toContain('DeviceControlError: DEVICE_UIPI_BLOCKED')
    cleanup()

    render(<StatefulRow toolName="device_act" block={settled('device_act', {
      call: null,
      content: [],
      error: { name: 'InterruptedError', code: 'interrupted' },
    })} />)
    expect(screen.getByText('设备操控已中止')).toBeTruthy()
    cleanup()

    render(<StatefulRow toolName="device_inspect" block={settled('device_inspect', {
      call: null,
      content: [],
    })} />)
    expect(screen.getByText('call-device_inspect')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

let nextStubKey = 0

function makePendingApproval(request: ApprovalPresentationRequest): {
  readonly pending: DeviceApprovalMatch
  readonly result: Promise<ApprovalDecision>
} {
  const completion = Promise.withResolvers<ApprovalDecision>()
  let settledFlag = false
  const pending: DeviceApprovalMatch = {
    kind: 'approval',
    key: `stub-approval:${++nextStubKey}`,
    toolName: request.toolName,
    reason: request.reason,
    displayReason: request.displayReason,
    get answerable() { return !settledFlag },
    answer: async (outcome: ApprovalDecision) => {
      settledFlag = true
      completion.resolve(outcome)
    },
  }
  return { pending, result: completion.promise }
}

describe('DeviceApprovalPanel', () => {
  it('maps four-part host displayReason into title, description, and amber warning popover', async () => {
    const { pending, result } = makePendingApproval({
      toolName: 'device_act',
      callId: 'call-1' as ToolCallId,
      displayReason: {
        en: [
          '1. App: WeChat — window "Chat" (WeChat.exe)',
          '2. Activate the button "Send"',
          '3. The target application is classified as high-risk (rule: high-risk-app).',
          '4. Foreground takeover with the physical mouse or keyboard; press Esc twice to stop.',
        ].join('\n'),
        zh: [
          '1. 应用：微信 — 窗口“聊天”（WeChat.exe）',
          '2. 激活按钮“发送”',
          '3. 目标应用被归类为高风险应用（规则：high-risk-app）。',
          '4. 前台接管物理鼠标或键盘；连按两次 Esc 紧急停止（硬件急停）。',
        ].join('\n'),
      },
    })
    let capturedInput: ApprovalCardInput | undefined
    const renderFactorySlot = vi.fn((_name: string, input: ApprovalCardInput) => {
      capturedInput = input
      return <div data-testid="approval-card">{input.title}</div>
    })
    render(<DeviceApprovalPanel {...({
      matched: pending,
      renderFactorySlot,
      resolveReason: reason => reason['zh'] ?? reason.en,
      t: tZh,
    } as DeviceApprovalComposerProps)} />)

    expect(renderFactorySlot).toHaveBeenCalledWith('conversation.approval.card', expect.any(Object))
    expect(capturedInput?.title).toBe('激活按钮“发送”')
    expect(capturedInput?.description).toContain('应用：微信')
    expect(capturedInput?.description).toContain('high-risk-app')
    expect(capturedInput?.warning).toEqual({
      label: '高危说明',
      title: '设备操控风险与急停说明',
      detail: '目标应用被归类为高风险应用（规则：high-risk-app）。\n\n前台接管物理鼠标或键盘；连按两次 Esc 紧急停止（硬件急停）。',
    })
    expect(capturedInput?.canAnswer()).toBe(true)
    await capturedInput?.onAllow()
    await expect(result).resolves.toBe('allowed-once')

    const { pending: rejectPending, result: rejectResult } = makePendingApproval({
      toolName: 'device_act',
      displayReason: {
        en: '1. App: X\n2. Click\n3. Reason\n4. Foreground',
      },
    })
    render(<DeviceApprovalPanel {...({
      matched: rejectPending,
      renderFactorySlot,
      resolveReason: reason => reason.en,
      t: tEn,
    } as DeviceApprovalComposerProps)} />)
    await capturedInput?.onReject()
    await expect(rejectResult).resolves.toBe('rejected')
  })

  it('falls back cleanly on unstructured or absent reasons and supports rejection', async () => {
    const { pending: unstructured, result: unstructuredResult } = makePendingApproval({
      toolName: 'device_act',
      reason: 'Custom policy check',
    })
    let captured: ApprovalCardInput | undefined
    const renderFactorySlot = vi.fn((_name: string, input: ApprovalCardInput) => {
      captured = input
      return <div />
    })
    render(<DeviceApprovalPanel {...({
      matched: unstructured,
      renderFactorySlot,
      resolveReason: reason => reason.en,
      t: tEn,
    } as DeviceApprovalComposerProps)} />)
    expect(captured?.title).toBe('Custom policy check')
    expect(captured?.warning).toBeUndefined()
    await captured?.onReject()
    await expect(unstructuredResult).resolves.toBe('rejected')

    const { pending: empty, result: emptyResult } = makePendingApproval({ toolName: 'device_act' })
    render(<DeviceApprovalPanel {...({
      matched: empty,
      renderFactorySlot,
      resolveReason: reason => reason.en,
      t: tEn,
    } as DeviceApprovalComposerProps)} />)
    expect(captured?.title).toBe('Device action requires human approval')
    expect(captured?.canAnswer()).toBe(true)
    await captured?.onAllow()
    await expect(emptyResult).resolves.toBe('allowed-once')
  })
})

describe('plugin registration & host entry', () => {
  it('registers dictionaries, all 4 toolviews, and priority-0 device_act approval selector', async () => {
    expect(inject).toEqual(['slots', 'locale'])
    expect(() => { hostApply() }).not.toThrow()

    const ctx = new Context()
    const registered: Array<{ options: Record<string, unknown>; component: unknown }> = []
    const registerLocale = vi.fn(() => vi.fn())
    const injectSlot = vi.fn((_name: string, mount: () => unknown) => {
      const res = mount()
      if (res !== null && typeof res === 'object' && Symbol.iterator in res) {
        for (const dispose of res as Iterable<() => void>) {
          expect(typeof dispose).toBe('function')
        }
      }
      return () => {}
    })
    const register = vi.fn((options: Record<string, unknown>, component: unknown) => {
      registered.push({ options, component })
      return () => {}
    })
    ctx.provide('slots', { inject: injectSlot, register } as never)
    ctx.provide('locale', {
      register: registerLocale,
      resolveText: (text: { en: string; zh?: string }) => text.zh ?? text.en,
    } as never)

    const fiber = ctx.plugin({ apply })
    await fiber.await()

    expect(registerLocale).toHaveBeenCalledOnce()
    const toolKeys = registered
      .filter(entry => entry.options.name === 'tool.call.toolview')
      .map(entry => entry.options.key)
    expect(toolKeys).toEqual(['device_list', 'device_inspect', 'device_capture', 'device_act'])

    const composerEntry = registered.find(entry => entry.options.name === 'conversation.composer')!
    expect(composerEntry.options.priority).toBe(0)
    expect(composerEntry.component).toBe(DeviceApprovalPanel)
    const select = composerEntry.options.select as (props: { pendingInteraction: unknown }) => unknown
    const injectFn = composerEntry.options.inject as () => { resolveReason: (reason: { en: string; zh?: string }) => string }
    const { pending: devicePending } = makePendingApproval({ toolName: 'device_act' })
    const { pending: bashPending } = makePendingApproval({ toolName: 'bash' })
    expect(select({ pendingInteraction: undefined })).toBeNull()
    expect(select({ pendingInteraction: { kind: 'question', toolName: 'device_act' } })).toBeNull()
    expect(select({ pendingInteraction: bashPending })).toBeNull()
    expect(select({ pendingInteraction: devicePending })).toBe(devicePending)
    expect(injectFn().resolveReason({ en: 'En', zh: '中' })).toBe('中')

    await ctx.fiber.dispose()
  })
})
