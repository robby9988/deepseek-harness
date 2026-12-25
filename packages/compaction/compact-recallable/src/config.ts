/**
 * Load-time validation and routed-model policy resolution for compact-recallable.
 *
 * @module @deepseek-ai/dsh-compact-recallable/config
 */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  ModelRecallableCompactPolicyConfig,
  RecallableCompactionConfig,
  RecallablePolicyConfig,
  ResolvedRecallableCompactSpec,
  ResolvedRecallableConfig,
  ResolvedRecallableTargetPolicy,
  ResolvedRetention,
} from './types.ts'

const DEFAULT_THRESHOLD_RATIO = 0.8
const DEFAULT_RETAIN_RATIO = 0.16
const DEFAULT_HEADROOM_TOKENS = 65_536
const DEFAULT_CHUNK_TOKENS = 8_000
const DEFAULT_STUB_TOKENS = 250
const DEFAULT_STATE_MAX_TOKENS = 2_048
const DEFAULT_RECENT_STUBS_CONTEXT = 2
const MAX_STUB_TO_CHUNK_RATIO = 0.25

const POLICY_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'compactionRetries',
  'maxOverflowRetries',
  'chunkTokens',
  'stubTokens',
  'stateMaxTokens',
  'recentStubsContext',
] as const

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  ...POLICY_CONFIG_KEYS,
  'modelPolicies',
  'auto',
])

const MODEL_POLICY_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  ...POLICY_CONFIG_KEYS,
])

/** Target-specific pressure configuration failure eligible for warning suppression. */
export class TargetPressureConfigError extends Error {
  /**
   * @param targetKey - exact provider/model route used as the warning key.
   * @param message - actionable configuration failure detail.
   */
  constructor(readonly targetKey: string, message: string) {
    super(message)
  }
}

/**
 * Resolve and validate service defaults plus exact-target partial overrides.
 * @param config - untrusted plugin configuration after Loader normalization.
 * @returns detached immutable defaults and validated exact-target overrides.
 */
export function resolveConfig(config: RecallableCompactionConfig = {}): ResolvedRecallableConfig {
  validateKeys(config, TOP_LEVEL_KEYS, 'RecallableCompactionConfig')
  validatePolicy(config, 'RecallableCompactionConfig')
  if (config.auto !== undefined && typeof config.auto !== 'boolean') {
    throw new Error('RecallableCompactionConfig: auto must be a boolean')
  }

  const headroomTokens = config.headroomTokens ?? DEFAULT_HEADROOM_TOKENS
  const maxTokens = config.maxTokens ?? headroomTokens
  assertPositiveInteger('RecallableCompactionConfig.maxTokens (explicit or from headroomTokens)', maxTokens)
  const thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const retention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO })
  validateRatioRetention(thresholdRatio, retention, 'RecallableCompactionConfig')

  const chunkTokens = config.chunkTokens ?? DEFAULT_CHUNK_TOKENS
  const stubTokens = config.stubTokens ?? DEFAULT_STUB_TOKENS
  const stateMaxTokens = config.stateMaxTokens ?? DEFAULT_STATE_MAX_TOKENS
  const recentStubsContext = config.recentStubsContext ?? DEFAULT_RECENT_STUBS_CONTEXT
  validateChunkBudgets(chunkTokens, stubTokens, 'RecallableCompactionConfig')

  const modelPolicies = resolveModelPolicies(config.modelPolicies)
  for (const [index, policy] of modelPolicies.entries()) {
    const scope = `RecallableCompactionConfig: modelPolicies[${index}]`
    if (policy.maxTokens === undefined && config.maxTokens === undefined && policy.headroomTokens !== undefined) {
      policy.maxTokens = policy.headroomTokens
    }
    assertPositiveInteger(`${scope}.maxTokens (explicit or from headroomTokens)`, policy.maxTokens ?? maxTokens)
    validateRatioRetention(policy.thresholdRatio ?? thresholdRatio, resolveRetention(policy, retention), scope)
    validateChunkBudgets(policy.chunkTokens ?? chunkTokens, policy.stubTokens ?? stubTokens, scope)
  }

  return deepFreeze({
    thresholdRatio,
    headroomTokens,
    ...retention,
    summarizationProvider: config.summarizationProvider ?? '',
    summarizationModel: config.summarizationModel ?? '',
    maxTokens,
    compactionRetries: config.compactionRetries ?? 1,
    maxOverflowRetries: config.maxOverflowRetries ?? 1,
    chunkTokens,
    stubTokens,
    stateMaxTokens,
    recentStubsContext,
    modelPolicies,
    auto: config.auto ?? true,
  })
}

/**
 * Merge the exact provider/model override over the validated default policy.
 * @param config - validated service defaults and override table.
 * @param target - exact durable provider/model route to match.
 * @returns detached immutable policy before model-capacity scaling.
 */
export function resolveTargetPolicy(
  config: ResolvedRecallableConfig,
  target: Pick<LlmCallConfig, 'provider' | 'model'>,
): ResolvedRecallableTargetPolicy {
  const override = config.modelPolicies.find(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))
  const inheritedRetention: ResolvedRetention = config.retainTokens === undefined
    ? { retainRatio: config.retainRatio }
    : { retainTokens: config.retainTokens }
  return deepFreeze({
    target: { provider: target.provider, model: target.model },
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? config.headroomTokens,
    ...resolveRetention(override ?? {}, inheritedRetention),
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    compactionRetries: override?.compactionRetries ?? config.compactionRetries,
    maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
    chunkTokens: override?.chunkTokens ?? config.chunkTokens,
    stubTokens: override?.stubTokens ?? config.stubTokens,
    stateMaxTokens: override?.stateMaxTokens ?? config.stateMaxTokens,
    recentStubsContext: override?.recentStubsContext ?? config.recentStubsContext,
  })
}

/**
 * Scale one routed policy into concrete token budgets for its model capacity.
 * @param policy - merged policy for the exact routed target.
 * @param contextWindow - positive adapter-owned capacity for that target.
 * @param reservedCompletionTokens - output tokens one routed request reserves.
 * @returns detached immutable pressure, retention, and chunking budgets.
 */
export function resolveCompactSpec(
  policy: ResolvedRecallableTargetPolicy,
  contextWindow: number,
  reservedCompletionTokens: number,
): ResolvedRecallableCompactSpec {
  const targetKey = `${policy.target.provider}/${policy.target.model}`
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `RecallableCompactionConfig: contextWindow (${contextWindow}) must be a positive integer`,
    )
  }
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `RecallableCompactionConfig: reservedCompletionTokens (${reservedCompletionTokens}) must be a non-negative integer`,
    )
  }
  const messageBudgetTokens = contextWindow - reservedCompletionTokens
  if (messageBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compact-recallable: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `of its ${contextWindow}-token context window, leaving no message budget`,
    )
  }
  const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens
  if (pressureBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compact-recallable: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `and ${policy.headroomTokens} headroom tokens of its ${contextWindow}-token context window, `
      + 'leaving no pressure budget',
    )
  }
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  const retainTokens = policy.retainTokens === undefined
    ? Math.floor(messageBudgetTokens * policy.retainRatio)
    : policy.retainTokens
  if (retainTokens >= thresholdTokens) {
    throw new TargetPressureConfigError(
      targetKey,
      `RecallableCompactionConfig: ${targetKey} retainTokens (${retainTokens}) must be less than threshold tokens ${thresholdTokens}`,
    )
  }
  return deepFreeze({
    target: { ...policy.target },
    contextWindow,
    thresholdRatio: policy.thresholdRatio,
    thresholdTokens,
    retainTokens,
    summarizationProvider: policy.summarizationProvider,
    summarizationModel: policy.summarizationModel,
    maxTokens: policy.maxTokens,
    compactionRetries: policy.compactionRetries,
    maxOverflowRetries: policy.maxOverflowRetries,
    chunkTokens: policy.chunkTokens,
    stubTokens: policy.stubTokens,
    stateMaxTokens: policy.stateMaxTokens,
    recentStubsContext: policy.recentStubsContext,
  })
}

function resolveRetention(config: RecallablePolicyConfig, fallback: ResolvedRetention): ResolvedRetention {
  if (config.retainTokens !== undefined) return { retainTokens: config.retainTokens }
  if (config.retainRatio !== undefined) return { retainRatio: config.retainRatio }
  return fallback
}

function validateRatioRetention(thresholdRatio: number, retention: ResolvedRetention, name: string): void {
  if (retention.retainRatio !== undefined && retention.retainRatio >= thresholdRatio) {
    throw new Error(
      `${name}: retainRatio (${retention.retainRatio}) must be less than the resolved thresholdRatio (${thresholdRatio})`,
    )
  }
}

function validateChunkBudgets(chunkTokens: number, stubTokens: number, name: string): void {
  if (chunkTokens < stubTokens * 2) {
    throw new Error(`${name}: chunkTokens (${chunkTokens}) must be >= stubTokens * 2 (${stubTokens * 2})`)
  }
  if (stubTokens / chunkTokens > MAX_STUB_TO_CHUNK_RATIO) {
    throw new Error(
      `${name}: stubTokens / chunkTokens (${(stubTokens / chunkTokens).toFixed(3)}) must be <= ${MAX_STUB_TO_CHUNK_RATIO}`,
    )
  }
}

function resolveModelPolicies(configured: unknown): ModelRecallableCompactPolicyConfig[] {
  if (configured === undefined) return []
  if (!Array.isArray(configured)) {
    throw new Error('RecallableCompactionConfig: modelPolicies must be an array')
  }
  const seen = new Set<string>()
  return configured.map((source: unknown, index) => {
    const name = `RecallableCompactionConfig: modelPolicies[${index}]`
    assertModelPolicy(source, name)
    const key = `${source.provider}\u0000${source.model}`
    if (seen.has(key)) {
      throw new Error(`RecallableCompactionConfig: duplicate model policy for ${source.provider}/${source.model}`)
    }
    seen.add(key)
    return { ...source }
  })
}

function assertModelPolicy(
  source: unknown,
  name: string,
): asserts source is ModelRecallableCompactPolicyConfig {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new Error(`${name} must be an object`)
  }
  validateKeys(source, MODEL_POLICY_KEYS, name)
  const record = source as Record<string, unknown>
  assertNonEmptyString(`${name}.provider`, record.provider)
  assertNonEmptyString(`${name}.model`, record.model)
  validatePolicy(record, name)
}

function validatePolicy(config: RecallablePolicyConfig | Record<string, unknown>, name: string): void {
  if (config.thresholdRatio !== undefined) assertRatio(`${name}.thresholdRatio`, config.thresholdRatio)
  if (config.headroomTokens !== undefined) assertIntAtLeast(`${name}.headroomTokens`, config.headroomTokens, 0)
  if (config.retainRatio !== undefined) assertRatio(`${name}.retainRatio`, config.retainRatio)
  if (config.retainTokens !== undefined) assertIntAtLeast(`${name}.retainTokens`, config.retainTokens, 0)
  if (config.retainRatio !== undefined && config.retainTokens !== undefined) {
    throw new Error(`${name}: retainRatio and retainTokens are mutually exclusive`)
  }
  if (config.maxTokens !== undefined) assertPositiveInteger(`${name}.maxTokens`, config.maxTokens)
  if (config.compactionRetries !== undefined) assertIntAtLeast(`${name}.compactionRetries`, config.compactionRetries, 0)
  if (config.maxOverflowRetries !== undefined) assertIntAtLeast(`${name}.maxOverflowRetries`, config.maxOverflowRetries, 0)
  if (config.chunkTokens !== undefined) assertIntAtLeast(`${name}.chunkTokens`, config.chunkTokens, 256)
  if (config.stubTokens !== undefined) assertIntAtLeast(`${name}.stubTokens`, config.stubTokens, 64)
  if (config.stateMaxTokens !== undefined) assertIntAtLeast(`${name}.stateMaxTokens`, config.stateMaxTokens, 128)
  if (config.recentStubsContext !== undefined) assertIntAtLeast(`${name}.recentStubsContext`, config.recentStubsContext, 0)
  validateSummarizationPair(config, name)
}

function validateSummarizationPair(config: RecallablePolicyConfig | Record<string, unknown>, name: string): void {
  const provider = config.summarizationProvider
  const model = config.summarizationModel
  if (provider !== undefined && typeof provider !== 'string') {
    throw new Error(`${name}.summarizationProvider must be a string`)
  }
  if (model !== undefined && typeof model !== 'string') {
    throw new Error(`${name}.summarizationModel must be a string`)
  }
  if (provider === undefined && model === undefined) return
  if (provider === undefined || model === undefined || (provider.length === 0) !== (model.length === 0)) {
    throw new Error(`${name}: summarizationProvider and summarizationModel must be set together as an empty or non-empty pair`)
  }
}

function validateKeys(config: object, keys: ReadonlySet<string>, name: string): void {
  for (const key of Object.keys(config)) {
    if (!keys.has(key)) throw new Error(`${name}: unknown key "${key}"`)
  }
}

function assertNonEmptyString(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`)
  }
}

function assertPositiveInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} (${String(value)}) must be a positive integer`)
  }
}

function assertIntAtLeast(name: string, value: unknown, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${name} (${String(value)}) must be an integer >= ${min}`)
  }
}

function assertRatio(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} (${String(value)}) must be a number in (0, 1]`)
  }
}
