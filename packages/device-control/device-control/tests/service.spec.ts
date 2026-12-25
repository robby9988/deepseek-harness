import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { Fiber } from '@deepseek-ai/cordis'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi, type Mock } from 'vitest'
import DeviceControlService, { DeviceControlError, DeviceId, TargetId, type DeviceActionAuditRecord, type DeviceProvider, type DeviceProviderActOutcome } from '../src/index.ts'
import type { DeviceAction, DeviceActRequest, DeviceExecContext, PendingApprovalContext } from '../src/types.ts'
import { CAPABILITIES, DEVICE, SNAPSHOT, TARGET, node, rect, segmentId, snapshot, target, visual } from './fixtures.ts'

class FakeApproval extends Service {
  static latest: FakeApproval | undefined
  readonly requests: ApprovalRequest[] = []
  respond: (request: ApprovalRequest) => Promise<ApprovalOutcome> = async () => 'allowed-once'
  constructor(ctx: Context) {
    super(ctx, 'approval')
    FakeApproval.latest = this
  }
  request(request: ApprovalRequest): Promise<ApprovalOutcome> {
    this.requests.push(request)
    return this.respond(request)
  }
}

const attachment: ImageAttachmentRef = { attachmentId: brandString<AttachmentId>('att-1'), mediaType: 'image/png', bytes: 10, width: 1, height: 1 }
const PHONE = DeviceId('phone')
const VAULT = TargetId('vault')
const CALL = brandString<ToolCallId>('call-1')

function outcome(): DeviceProviderActOutcome {
  return {
    detail: 'Invoked "Save"',
    postSnapshot: snapshot({ nodes: [node({ shortId: 'root', role: 'window', name: 'Root' }), node({ shortId: 'a', name: 'Saved', parentShortId: 'root' })] }),
    visual: visual({ segments: [{ segmentId: segmentId('sg1'), layout: 'roi_strip_only', dirtyPct: 2, dirtyBoxes: [rect(0, 0, 50, 20)], attachment }] }),
  }
}

function provider(options: { deviceId?: DeviceProvider['deviceId']; interrupt?: (reason: string) => void; listTargets?: DeviceProvider['listTargets']; act?: Mock<DeviceProvider['act']> } = {}): { device: DeviceProvider; act: Mock<DeviceProvider['act']> } {
  const act = options.act ?? vi.fn(async () => outcome())
  const base = {
    deviceId: options.deviceId ?? DEVICE,
    displayName: 'Windows 11',
    capabilities: CAPABILITIES,
    listTargets: options.listTargets ?? (async () => [target()]),
    inspectTree: async () => snapshot({ nodes: [node({ shortId: 'p', role: 'input', name: 'Pin', password: true })] }),
    capture: async () => ({ target: target(), attachment, capturedAtMs: 1, width: 1000, height: 800, maskedRects: [] }),
    act,
    observeShadow: async () => ({ target: target(), observedAtMs: 1, seamContinuity: 'aligned', dirtyPct: 0, summary: 'idle' }),
  } satisfies DeviceProvider
  const device = options.interrupt === undefined ? base : { ...base, interrupt: options.interrupt }
  return { device, act }
}

async function fixture(config: { approval?: boolean; mutations?: boolean; provider?: DeviceProvider; act?: Mock<DeviceProvider['act']> } = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  let approval: FakeApproval | undefined
  let approvalFiber: Fiber | undefined
  if (config.approval !== false) {
    approvalFiber = await ctx.plugin(FakeApproval)
    approval = FakeApproval.latest
  }
  await ctx.plugin(DeviceControlService, { enableMutations: config.mutations ?? true })
  const service = ctx.deviceControl
  const built = config.act === undefined ? provider() : provider({ act: config.act })
  const device = config.provider ?? built.device
  const act = config.act ?? built.act
  service.registerProvider(device)
  const events: DeviceActionAuditRecord[] = []
  ctx.on('device-control/action', (record) => { events.push(record) })
  return { ctx, service, device, act, approval, approvalFiber, events }
}

const agent = { id: brandString<Agent['id']>('agent-1') } as Agent
const otherAgent = { id: brandString<Agent['id']>('agent-2') } as Agent

function exec(overrides: Partial<DeviceExecContext> = {}): DeviceExecContext {
  return { agent, callId: CALL, toolName: 'device_act', signal: new AbortController().signal, ...overrides }
}

function actRequest(action: DeviceAction, overrides: Partial<DeviceActRequest> = {}): DeviceActRequest {
  return { deviceId: DEVICE, target: target(), snapshotId: SNAPSHOT, action, ...overrides }
}

const code = (expected: string) => (error: unknown) => error instanceof DeviceControlError && error.code === expected

describe('provider registration', () => {
  it('rejects a duplicate device identity and releases it on disposal', async () => {
    const { service } = await fixture()
    expect(() => service.registerProvider(provider().device)).toThrow('"win11" is already registered')
    const dispose = service.registerProvider(provider({ deviceId: PHONE }).device)
    expect(service.listDevices()).toEqual([{ deviceId: DEVICE, displayName: 'Windows 11', capabilities: CAPABILITIES }, { deviceId: PHONE, displayName: 'Windows 11', capabilities: CAPABILITIES }])
    await dispose()
    expect(service.listDevices()).toHaveLength(1)
  })

  it('releases a provider when its plugin unloads', async () => {
    const { ctx, service } = await fixture()
    const plugin = ctx.plugin({ name: 'test-device-provider', inject: ['deviceControl'], apply(scope: Context) { scope.deviceControl.registerProvider(provider({ deviceId: PHONE }).device) } })
    await plugin
    expect(service.listDevices()).toHaveLength(2)
    await plugin.dispose()
    expect(service.listDevices()).toHaveLength(1)
  })
})

describe('steering epochs', () => {
  it('advances per Agent and interrupts providers that expose the hook', async () => {
    const interrupted: string[] = []
    const { service } = await fixture()
    service.registerProvider(provider({ deviceId: PHONE, interrupt: reason => interrupted.push(reason) }).device)
    expect(service.currentSteeringEpoch(agent)).toBe(0)
    expect(service.advanceSteeringEpoch(agent, 'new instruction')).toBe(1)
    expect(service.advanceSteeringEpoch(agent, 'stop')).toBe(2)
    expect(service.currentSteeringEpoch(agent)).toBe(2)
    expect(service.currentSteeringEpoch(otherAgent)).toBe(0)
    expect(interrupted).toEqual(['new instruction', 'stop'])
  })
})

describe('reads', () => {
  it('lists only targets the privacy deny-list allows', async () => {
    const { service } = await fixture({ provider: provider({ listTargets: async () => [target(), target({ targetId: VAULT, appIdentifier: 'keepassxc.exe' })] }).device })
    expect((await service.listTargets(DEVICE, exec().signal)).map(entry => entry.targetId)).toEqual([TARGET])
    await expect(service.listTargets(PHONE, exec().signal)).rejects.toSatisfy(code('DEVICE_UNAVAILABLE'))
  })

  it('inspects a target into XML with sensitive masks', async () => {
    const { service } = await fixture()
    const result = await service.inspect({ deviceId: DEVICE, targetId: TARGET }, exec().signal)
    expect(result.xml).toContain('<pwd id="p" name="Pin" masked="true"')
    expect(result.sensitiveMaskRects).toEqual([{ x: 0, y: 0, width: 104, height: 54 }])
    await expect(service.inspect({ deviceId: DEVICE, targetId: VAULT }, exec().signal)).rejects.toSatisfy(code('DEVICE_TARGET_UNAVAILABLE'))
    await expect(service.inspect({ deviceId: PHONE, targetId: TARGET }, exec().signal)).rejects.toSatisfy(code('DEVICE_UNAVAILABLE'))
  })

  it('applies the privacy deny-list before capture and shadow observation', async () => {
    const { service } = await fixture({ provider: provider({ listTargets: async () => [target(), target({ targetId: VAULT, appIdentifier: '1password.exe' })] }).device })
    await expect(service.capture({ deviceId: DEVICE, targetId: VAULT }, exec().signal)).rejects.toSatisfy(code('DEVICE_PRIVACY_BLOCKED'))
    await expect(service.observeShadow({ deviceId: DEVICE, targetId: VAULT }, exec().signal)).rejects.toSatisfy(code('DEVICE_PRIVACY_BLOCKED'))
    expect((await service.capture({ deviceId: DEVICE, targetId: TARGET }, exec().signal)).attachment).toBe(attachment)
    expect((await service.observeShadow({ deviceId: DEVICE, targetId: TARGET }, exec().signal)).summary).toBe('idle')
  })
})

describe('act', () => {
  it('refuses every action while mutations are disabled', async () => {
    const { service, act } = await fixture({ mutations: false })
    await expect(service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'down', amount: 1 }), exec())).rejects.toSatisfy(code('DEVICE_UNSUPPORTED_ACTION'))
    expect(act).not.toHaveBeenCalled()
  })

  it('auto-approves a low-risk semantic action and emits its audit record', async () => {
    const { service, act, events } = await fixture()
    const baseline = snapshot({ nodes: [node({ shortId: 'root', role: 'window', name: 'Root' })] })
    const result = await service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'down', amount: 1 }, { baseline }), exec())
    expect(result.audit).toMatchObject({ deviceId: DEVICE, targetId: TARGET, appIdentifier: 'notepad.exe', actionType: 'scroll', riskLevel: 'L1-low-risk', riskRuleId: 'semantic-safe', decision: 'auto-low-risk', controlMode: 'background-semantic', steeringEpoch: 0 })
    expect(result.audit.actionId).toBe(result.actionId)
    expect(events).toEqual([result.audit])
    expect(result.tier).toBe('L0')
    expect(result.attachments).toEqual([])
    expect(result.xml).toContain('<action_feedback tier="L0" action="scroll" result="Invoked &quot;Save&quot;">')
    expect(result.treeDiff.changes.map(change => change.shortId)).toEqual(['a'])
    expect(act).toHaveBeenCalledTimes(1)
    expect(service.pendingApprovalOf(CALL)).toBeUndefined()
  })

  it('registers the pending approval context and requests a human decision for a high-risk action', async () => {
    const { service, act, approval, events } = await fixture()
    const request = actRequest({ type: 'type_text', text: 'hello' })
    approval!.respond = async (pending) => {
      const context = service.pendingApprovalOf(CALL)
      expect(context).toMatchObject({ callId: CALL, action: request.action, target: request.target })
      expect(pending.signal?.aborted).toBe(false)
      expect(pending.reason).toBe(context!.risk.copy.displayReason.en)
      expect(pending.displayReason).toEqual(context!.risk.copy.displayReason)
      return 'allowed-once'
    }
    const result = await service.act(request, exec())
    expect(approval!.requests[0]).toMatchObject({ agent, toolName: 'device_act', callId: CALL })
    expect(result.audit).toMatchObject({ actionType: 'type_text', decision: 'human-approved', riskRuleId: 'tier3-foreground-input', controlMode: 'foreground-input' })
    expect(events).toEqual([result.audit])
    expect(act).toHaveBeenCalledTimes(1)
    expect(service.pendingApprovalOf(CALL)).toBeUndefined()
  })

  it('maps each refusal outcome to its error code and clears the pending context', async () => {
    const cases: [ApprovalOutcome, string][] = [['rejected', 'DEVICE_APPROVAL_REJECTED'], ['cancelled', 'DEVICE_APPROVAL_CANCELLED'], ['unavailable', 'DEVICE_APPROVAL_UNAVAILABLE']]
    for (const [outcome, expected] of cases) {
      const { service, act, approval } = await fixture()
      approval!.respond = async () => outcome
      await expect(service.act(actRequest({ type: 'pointer_click', point: [1, 1], button: 'left' }), exec())).rejects.toSatisfy(code(expected))
      expect(act).not.toHaveBeenCalled()
      expect(service.pendingApprovalOf(CALL)).toBeUndefined()
    }
  })

  it('fails closed when no approval service is composed', async () => {
    const { service, act } = await fixture({ approval: false })
    await expect(service.act(actRequest({ type: 'key_combo', keys: ['ctrl', 's'] }), exec())).rejects.toSatisfy(code('DEVICE_APPROVAL_UNAVAILABLE'))
    expect(act).not.toHaveBeenCalled()
  })

  it('refuses a superseded epoch after approval without dispatching', async () => {
    const { service, act, approval } = await fixture()
    approval!.respond = async () => {
      service.advanceSteeringEpoch(agent, 'user redirected')
      return 'allowed-once'
    }
    await expect(service.act(actRequest({ type: 'post_click', shortId: 'a' }), exec())).rejects.toSatisfy(code('DEVICE_SUPERSEDED_EPOCH'))
    expect(act).not.toHaveBeenCalled()
  })

  it('rejects an action planned under a superseded request epoch before prompting the user', async () => {
    const { service, act, approval } = await fixture()
    service.advanceSteeringEpoch(agent, 'user redirected')
    await expect(service.act(actRequest({ type: 'type_text', text: 'x' }, { steeringEpoch: 0 }), exec())).rejects.toSatisfy(code('DEVICE_SUPERSEDED_EPOCH'))
    expect(approval!.requests).toHaveLength(0)
    expect(act).not.toHaveBeenCalled()
    expect(service.pendingApprovalOf(CALL)).toBeUndefined()
  })

  it('dispatches under the request epoch while it is current and records it', async () => {
    const { service, act } = await fixture()
    const epoch = service.advanceSteeringEpoch(agent, 'go on')
    const result = await service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'down', amount: 1 }, { steeringEpoch: epoch }), exec())
    expect(result.audit.steeringEpoch).toBe(epoch)
    expect(act).toHaveBeenCalledTimes(1)
  })

  it('carries the preview attachment on the pending approval context only when the request supplies it', async () => {
    const { service, approval } = await fixture()
    const seen: (PendingApprovalContext | undefined)[] = []
    approval!.respond = async () => {
      seen.push(service.pendingApprovalOf(CALL))
      return 'allowed-once'
    }
    await service.act(actRequest({ type: 'type_text', text: 'x' }, { previewAttachment: attachment }), exec())
    expect(seen[0]?.previewAttachment).toBe(attachment)
    await service.act(actRequest({ type: 'type_text', text: 'x' }), exec())
    expect(seen[1]).toBeDefined()
    expect(Object.hasOwn(seen[1]!, 'previewAttachment')).toBe(false)
  })

  it('keeps acting for an Agent when another Agent advances its epoch', async () => {
    const { service, act, approval } = await fixture()
    approval!.respond = async () => {
      service.advanceSteeringEpoch(otherAgent, 'unrelated')
      return 'allowed-once'
    }
    await service.act(actRequest({ type: 'post_click', shortId: 'a' }), exec())
    expect(act).toHaveBeenCalledTimes(1)
  })

  it('honors caller cancellation before approval and before dispatch', async () => {
    const { service, act, approval } = await fixture()
    const before = new AbortController()
    before.abort(new Error('caller gone'))
    await expect(service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'up', amount: 1 }), exec({ signal: before.signal }))).rejects.toThrow('caller gone')
    const during = new AbortController()
    approval!.respond = async (pending) => {
      during.abort(new Error('caller gone'))
      expect(pending.signal?.aborted).toBe(true)
      return 'allowed-once'
    }
    await expect(service.act(actRequest({ type: 'type_text', text: 'x' }), exec({ signal: during.signal }))).rejects.toThrow('caller gone')
    expect(act).not.toHaveBeenCalled()
  })

  it('cancels an in-flight approval when the approval service unloads', async () => {
    const { service, act, approval, approvalFiber } = await fixture()
    const requested = Promise.withResolvers<undefined>()
    approval!.respond = (pending) => {
      requested.resolve(undefined)
      return new Promise((resolve) => {
        pending.signal!.addEventListener('abort', () => { resolve('cancelled') }, { once: true })
      })
    }
    const pending = service.act(actRequest({ type: 'type_text', text: 'x' }), exec())
    await requested.promise
    expect(approval!.requests).toHaveLength(1)
    await approvalFiber!.dispose()
    await expect(pending).rejects.toSatisfy(code('DEVICE_APPROVAL_UNAVAILABLE'))
    expect(act).not.toHaveBeenCalled()
    expect(service.pendingApprovalOf(CALL)).toBeUndefined()
    await expect(service.act(actRequest({ type: 'type_text', text: 'x' }), exec())).rejects.toSatisfy(code('DEVICE_APPROVAL_UNAVAILABLE'))
  })

  it('aborts in-flight work when the service unloads', async () => {
    const { ctx, service } = await fixture()
    await ctx.fiber.dispose()
    await expect(service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'up', amount: 1 }), exec())).rejects.toSatisfy(code('DEVICE_DISPOSED'))
  })

  it('rejects forged target metadata that does not match the live target', async () => {
    const { service, act } = await fixture()
    const forged = target({ win32: { windowHandle: '999', processId: 42, windowClass: 'Notepad', integrityLevel: 'medium' } })
    await expect(service.act(actRequest({ type: 'invoke', shortId: 'a' }, { target: forged }), exec()))
      .rejects.toSatisfy(code('DEVICE_INVALID_ARGS'))
    expect(act).not.toHaveBeenCalled()
  })

  it('applies the privacy deny-list to launch_app and passes the action to the provider', async () => {
    const { service, act } = await fixture()
    expect(service.config.enableMutations).toBe(true)
    await expect(service.act(actRequest({ type: 'launch_app', packageName: 'com.bank.banking' }), exec())).rejects.toSatisfy(code('DEVICE_PRIVACY_BLOCKED'))
    const result = await service.act(actRequest({ type: 'invoke', shortId: 'a' }, { explicitVisual: 'full' }), exec())
    expect(act).toHaveBeenCalledWith({ target: target(), action: { type: 'invoke', shortId: 'a' }, snapshotId: SNAPSHOT }, expect.any(AbortSignal))
    expect(result.tier).toBe('L3')
    expect(result.attachments).toEqual([attachment])
    expect(result.detail).toBe('Invoked "Save"')
  })

  it('omits segments without a persisted image from the attachments', async () => {
    const base = outcome()
    const act = vi.fn(async () => ({
      ...base,
      visual: visual({ segments: [{ segmentId: segmentId('sg0'), layout: 'static', dirtyPct: 0, dirtyBoxes: [] }, ...base.visual.segments] }),
    }))
    const { service } = await fixture({ act })
    const result = await service.act(actRequest({ type: 'scroll', shortId: 'a', direction: 'down', amount: 1 }, { explicitVisual: 'full' }), exec())
    expect(result.tier).toBe('L3')
    expect(result.attachments).toEqual([attachment])
  })
})
