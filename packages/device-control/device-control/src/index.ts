/**
 * Service Definition for the device-control capability seam: provider registration, steering
 * epochs, the out-of-band privacy and risk gateways, feedback planning, and the action audit
 * event. Consumers call only `ctx.deviceControl` and never a provider directly.
 * @module @deepseek-ai/dsh-device-control
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type ApprovalService from '@deepseek-ai/dsh-user-approval'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { ActionId, type DeviceId, type TargetId } from './brand.ts'
import { deviceControlConfig, resolveDeviceControlConfig, type DeviceControlConfig, type DeviceControlConfigInput } from './config.ts'
import { DeviceControlError } from './error.ts'
import { computeTreeDiff, selectFeedbackTier } from './feedback.ts'
import { assertPackageAllowed, assertTargetAllowed, extractSensitiveMaskRects, targetBlockReason } from './privacy.ts'
import { evaluateActionRisk } from './risk.ts'
import type {
  AuditDecision,
  DeviceActionAuditRecord,
  DeviceActRequest,
  DeviceActResult,
  DeviceCaptureRequest,
  DeviceCaptureResult,
  DeviceExecContext,
  DeviceInspectRequest,
  DeviceInspectResult,
  DeviceProvider,
  DeviceShadowRequest,
  DeviceTarget,
  PendingApprovalContext,
  RiskEvaluation,
  ShadowObservation,
  SteeringEpoch,
} from './types.ts'
import { renderActionFeedbackXml, renderDeviceStateXml } from './xml.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    deviceControl: DeviceControlService
  }

  interface Events {
    /**
     * One device action finished through the gateway, whether approved automatically or by a
     * human. Listeners receive the durable audit record; a listener failure is logged and does
     * not undo the action.
     * @param record - audit facts of the finished action.
     * @mode parallel
     */
    'device-control/action'(record: DeviceActionAuditRecord): void
  }
}

/** One registered provider as `listDevices` reports it. */
export interface DeviceSummary {
  readonly deviceId: DeviceId
  readonly displayName: string
  readonly capabilities: DeviceProvider['capabilities']
}

/** Live approval service of one dependency generation; a replaced or unloaded service voids it. */
interface ApprovalGeneration {
  readonly service: ApprovalService
  readonly signal: AbortSignal
}

/**
 * Provider-neutral device-control gateway (`ctx.deviceControl`). Providers register through
 * {@link DeviceControlService.registerProvider}; every read and write passes the privacy deny-list,
 * and every write passes the risk gate before dispatch.
 */
export class DeviceControlService extends Service {
  static Config = deviceControlConfig

  private readonly providers = new Map<DeviceId, DeviceProvider>()
  private readonly epochs = new WeakMap<Agent, SteeringEpoch>()
  private readonly pending = new Map<DeviceExecContext['callId'], PendingApprovalContext>()
  private readonly lifecycle = new AbortController()
  private approvalGeneration: ApprovalGeneration | undefined
  private readonly resolvedConfig: DeviceControlConfig

  constructor(ctx: Context, config: DeviceControlConfigInput = {}) {
    super(ctx, 'deviceControl')
    this.resolvedConfig = resolveDeviceControlConfig(config)
    ctx.effect(() => () => {
      this.lifecycle.abort(new DeviceControlError('The device-control service was unloaded.', 'DEVICE_DISPOSED'))
    }, 'deviceControl.lifecycle')
    ctx.inject(['approval'], (scope) => {
      const controller = new AbortController()
      this.approvalGeneration = { service: scope.approval, signal: controller.signal }
      // The dependency scope ends on service replacement as well as removal; its grants
      // expire even after approval, while a write waits in the provider queue.
      return () => {
        this.approvalGeneration = undefined
        controller.abort(new DeviceControlError(
          'The approval service was unloaded. Request approval again before retrying this device action.',
          'DEVICE_APPROVAL_UNAVAILABLE',
        ))
      }
    })
  }

  /** Resolved settings; providers read burst and feedback budgets from here instead of their own copies. */
  get config(): DeviceControlConfig {
    return this.resolvedConfig
  }

  /**
   * Reserve one device identity until the contribution is disposed; a second registration of the
   * identity fails, including while the first is closing.
   * @param provider - provider implementation that owns its device resources.
   * @returns the effect disposer that releases this exact registration.
   */
  registerProvider(provider: DeviceProvider): () => Promise<void> {
    if (this.providers.has(provider.deviceId)) {
      throw new Error(`device-control provider "${provider.deviceId}" is already registered`)
    }
    return this.ctx.effect(() => {
      this.providers.set(provider.deviceId, provider)
      return () => {
        this.providers.delete(provider.deviceId)
      }
    }, 'deviceControl.registerProvider()')
  }

  /**
   * Report every registered provider with its display name and capabilities.
   * @returns the registered devices in registration order.
   */
  listDevices(): readonly DeviceSummary[] {
    return [...this.providers.values()].map(provider => ({
      deviceId: provider.deviceId,
      displayName: provider.displayName,
      capabilities: provider.capabilities,
    }))
  }

  /**
   * Move an Agent to the next steering epoch; actions planned under earlier epochs are superseded.
   * Providers with an `interrupt` hook stop in-flight work for the superseded epoch.
   * @param agent - Agent whose steering changed, such as by a new user instruction.
   * @param reason - human-readable interruption reason forwarded to providers.
   * @returns the new epoch.
   */
  advanceSteeringEpoch(agent: Agent, reason: string): SteeringEpoch {
    const epoch = (this.epochs.get(agent) ?? 0) + 1
    this.epochs.set(agent, epoch)
    for (const provider of this.providers.values()) provider.interrupt?.(reason)
    return epoch
  }

  /**
   * Read an Agent's current steering epoch.
   * @param agent - Agent to read.
   * @returns the current epoch; `0` before the first advance.
   */
  currentSteeringEpoch(agent: Agent): SteeringEpoch {
    return this.epochs.get(agent) ?? 0
  }

  /**
   * List the addressable targets of one device, omitting targets the privacy deny-list blocks.
   * @param deviceId - registered device.
   * @param signal - caller cancellation.
   * @returns allowed targets in provider order.
   */
  async listTargets(deviceId: DeviceId, signal: AbortSignal): Promise<readonly DeviceTarget[]> {
    const provider = this.requireProvider(deviceId)
    const targets = await provider.listTargets(signal)
    return targets.filter(target => targetBlockReason(target, this.resolvedConfig) === undefined)
  }

  /**
   * Capture a UI tree snapshot after the privacy check and render it as model-visible XML.
   * @param request - device and target to inspect.
   * @param signal - caller cancellation.
   * @returns the snapshot, its XML, and the rectangles to mask in any image of the target.
   */
  async inspect(request: DeviceInspectRequest, signal: AbortSignal): Promise<DeviceInspectResult> {
    const provider = this.requireProvider(request.deviceId)
    const target = await this.requireTarget(provider, request.targetId, signal)
    assertTargetAllowed(target, this.resolvedConfig)
    const snapshot = await provider.inspectTree({ deviceId: request.deviceId, targetId: target.targetId }, signal)
    return {
      snapshot,
      xml: renderDeviceStateXml({ snapshot, config: this.resolvedConfig }),
      sensitiveMaskRects: extractSensitiveMaskRects(snapshot, this.resolvedConfig),
    }
  }

  /**
   * Capture one redacted image of a target after the privacy check; the provider applies the masks.
   * @param request - device and target to capture.
   * @param signal - caller cancellation.
   * @returns the persisted redacted image.
   */
  async capture(request: DeviceCaptureRequest, signal: AbortSignal): Promise<DeviceCaptureResult> {
    const provider = this.requireProvider(request.deviceId)
    const target = await this.requireTarget(provider, request.targetId, signal)
    assertTargetAllowed(target, this.resolvedConfig)
    return provider.capture({ deviceId: request.deviceId, targetId: target.targetId }, signal)
  }

  /**
   * Observe a target without producing model-visible output; the privacy check still applies.
   * @param request - device and target to observe.
   * @param signal - caller cancellation.
   * @returns the shadow observation.
   */
  async observeShadow(request: DeviceShadowRequest, signal: AbortSignal): Promise<ShadowObservation> {
    const provider = this.requireProvider(request.deviceId)
    const target = await this.requireTarget(provider, request.targetId, signal)
    assertTargetAllowed(target, this.resolvedConfig)
    return provider.observeShadow({ deviceId: request.deviceId, targetId: target.targetId }, signal)
  }

  /**
   * The approval context registered for a pending high-risk action.
   * @param callId - tool call that requested the action.
   * @returns the context while the action waits for a decision; `undefined` otherwise.
   */
  pendingApprovalOf(callId: DeviceExecContext['callId']): PendingApprovalContext | undefined {
    return this.pending.get(callId)
  }

  /**
   * Perform one action: require mutations to be enabled, pass the privacy deny-list and the risk
   * gate, obtain a human decision for high-risk actions, re-check the steering epoch before and
   * after that decision, dispatch to the provider, plan L0–L3 feedback, and emit the audit record.
   * @param request - target, planned snapshot, action, optional baseline, optional planned steering epoch
   *   and approval preview, and explicit feedback overrides.
   * @param exec - owning Agent, tool call, tool name, and caller cancellation.
   * @returns the canonical result with the model-visible feedback XML.
   */
  async act(request: DeviceActRequest, exec: DeviceExecContext): Promise<DeviceActResult> {
    if (!this.resolvedConfig.enableMutations) {
      throw new DeviceControlError('Device mutations are disabled by configuration.', 'DEVICE_UNSUPPORTED_ACTION')
    }
    const signal = AbortSignal.any([exec.signal, this.lifecycle.signal])
    signal.throwIfAborted()
    const provider = this.requireProvider(request.deviceId)
    const expectedEpoch = request.steeringEpoch ?? this.currentSteeringEpoch(exec.agent)
    // A queued action planned under a superseded epoch fails before any prompt reaches the user.
    this.assertEpoch(exec.agent, expectedEpoch)
    const liveTarget = await this.requireTarget(provider, request.target.targetId, signal)
    if (liveTarget.win32?.windowHandle !== request.target.win32?.windowHandle
      || liveTarget.win32?.processId !== request.target.win32?.processId
      || liveTarget.win32?.windowClass !== request.target.win32?.windowClass
      || liveTarget.appIdentifier !== request.target.appIdentifier) {
      throw new DeviceControlError('The action target metadata does not match the live device target.', 'DEVICE_INVALID_ARGS')
    }
    assertTargetAllowed(liveTarget, this.resolvedConfig)
    if (request.action.type === 'launch_app') assertPackageAllowed(request.action.packageName, this.resolvedConfig)
    const risk = evaluateActionRisk({
      target: liveTarget,
      action: request.action,
      snapshot: request.baseline,
      seamContinuity: request.baseline?.seamContinuity ?? 'initial',
      config: this.resolvedConfig,
    })
    let decision: AuditDecision = 'auto-low-risk'
    if (risk.level === 'L2-high-risk') {
      decision = 'human-approved'
      await this.approve({ ...request, target: liveTarget }, risk, exec, signal)
    }
    this.assertEpoch(exec.agent, expectedEpoch)
    signal.throwIfAborted()
    const outcome = await provider.act({ target: liveTarget, action: request.action, snapshotId: request.snapshotId }, signal)
    const postSnapshot = outcome.postSnapshot
    const treeDiff = computeTreeDiff(request.baseline, postSnapshot)
    const tier = selectFeedbackTier({
      treeDiff,
      visual: outcome.visual,
      postSnapshot,
      explicitVisual: request.explicitVisual,
      explicitSom: request.explicitSom,
      config: this.resolvedConfig,
    })
    const actionId = ActionId(randomUUID())
    const record: DeviceActionAuditRecord = {
      actionId,
      deviceId: request.deviceId,
      targetId: liveTarget.targetId,
      appIdentifier: liveTarget.appIdentifier,
      actionType: request.action.type,
      riskLevel: risk.level,
      riskRuleId: risk.ruleId,
      decision,
      controlMode: risk.controlMode,
      steeringEpoch: expectedEpoch,
      timestampMs: Date.now(),
    }
    this.ctx.emit('device-control/action', record)
    const attachments = tier === 'L0' ? [] : outcome.visual.segments.flatMap(segment => segment.attachment === undefined ? [] : [segment.attachment])
    const xml = renderActionFeedbackXml({
      action: request.action,
      detail: outcome.detail,
      tier,
      treeDiff,
      visual: outcome.visual,
      config: this.resolvedConfig,
    })
    return {
      actionId,
      audit: record,
      tier,
      xml,
      detail: outcome.detail,
      postSnapshot,
      treeDiff,
      visual: outcome.visual,
      attachments,
    }
  }

  private requireProvider(deviceId: DeviceId): DeviceProvider {
    const provider = this.providers.get(deviceId)
    if (provider === undefined) throw new DeviceControlError(`device-control: no provider registered for "${deviceId}"`, 'DEVICE_UNAVAILABLE')
    return provider
  }

  private async requireTarget(provider: DeviceProvider, targetId: TargetId, signal: AbortSignal): Promise<DeviceTarget> {
    const target = (await provider.listTargets(signal)).find(candidate => candidate.targetId === targetId)
    if (target === undefined) throw new DeviceControlError(`device-control: target "${targetId}" is not addressable`, 'DEVICE_TARGET_UNAVAILABLE')
    return target
  }

  private assertEpoch(agent: Agent, expected: SteeringEpoch): void {
    const current = this.currentSteeringEpoch(agent)
    if (current !== expected) {
      throw new DeviceControlError(`device-control: steering epoch advanced to ${current}; plan the action again`, 'DEVICE_SUPERSEDED_EPOCH')
    }
  }

  private async approve(
    request: DeviceActRequest,
    risk: RiskEvaluation,
    exec: DeviceExecContext,
    signal: AbortSignal,
  ): Promise<void> {
    const generation = this.approvalGeneration
    if (generation === undefined) {
      throw new DeviceControlError('No approval service is available for this high-risk device action.', 'DEVICE_APPROVAL_UNAVAILABLE')
    }
    const combined = AbortSignal.any([signal, generation.signal])
    combined.throwIfAborted()
    this.pending.set(exec.callId, {
      callId: exec.callId,
      target: request.target,
      action: request.action,
      risk,
      ...(request.previewAttachment === undefined ? {} : { previewAttachment: request.previewAttachment }),
    })
    try {
      const outcome = await generation.service.request({
        agent: exec.agent,
        toolName: exec.toolName,
        callId: exec.callId,
        reason: risk.copy.displayReason.en,
        displayReason: risk.copy.displayReason,
        signal: combined,
      })
      // A grant from an unloaded or replaced approval service expires before it is honored.
      combined.throwIfAborted()
      switch (outcome) {
        case 'allowed-once':
          break
        case 'rejected':
          throw new DeviceControlError('The user rejected this device action.', 'DEVICE_APPROVAL_REJECTED')
        case 'cancelled':
          throw new DeviceControlError('Approval for this device action was cancelled.', 'DEVICE_APPROVAL_CANCELLED')
        case 'unavailable':
          throw new DeviceControlError('No approval channel is available for this device action.', 'DEVICE_APPROVAL_UNAVAILABLE')
        /* v8 ignore next -- ApprovalService returns the closed ApprovalOutcome union handled above. */
        default:
          assertNever(outcome, 'ApprovalOutcome')
      }
    } finally {
      this.pending.delete(exec.callId)
    }
  }
}

export default DeviceControlService

export { ActionId, DeviceId, SegmentId, SnapshotId, TargetId } from './brand.ts'
export type { DeviceControlErrorCode } from './error.ts'
export { DeviceControlError } from './error.ts'
export {
  DEFAULT_BLOCKED_APPS,
  DEFAULT_BLOCKED_PACKAGES,
  DEFAULT_BLOCKED_WINDOW_CLASSES,
  DEFAULT_HIGH_RISK_APPS,
  DEFAULT_HIGH_RISK_KEYWORDS_EN,
  DEFAULT_HIGH_RISK_KEYWORDS_ZH,
  deviceControlConfig,
  resolveDeviceControlConfig,
} from './config.ts'
export type {
  DeviceControlBurstConfig,
  DeviceControlConfig,
  DeviceControlConfigInput,
  DeviceControlFeedbackConfig,
  DeviceControlPrivacyConfig,
  DeviceControlRiskConfig,
} from './config.ts'
export { assertPackageAllowed, assertTargetAllowed, extractSensitiveMaskRects, identifierBlocked, normalizeIdentifier, targetBlockReason } from './privacy.ts'
export { controlModeOf, describeAction, describeControl, evaluateActionRisk, resolveControl } from './risk.ts'
export type { EvaluateActionRiskInput, ResolvedControl, RiskRuleId } from './risk.ts'
export { computeTreeDiff, selectFeedbackTier, visualDirtyPct } from './feedback.ts'
export type { SelectFeedbackTierInput } from './feedback.ts'
export { escapeXmlAttr, escapeXmlText, pruneUiNodes, renderActionFeedbackXml, renderDeviceStateXml } from './xml.ts'
export type { ActionFeedbackXmlInput, DeviceStateXmlInput } from './xml.ts'
export type * from './types.ts'
