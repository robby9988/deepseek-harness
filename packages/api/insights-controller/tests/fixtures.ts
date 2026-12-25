/** Type-complete empty results the controller specs route through a fake provider. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ContextInspectionResult,
  FleetLineageResult,
  InsightsDaySessionsResult,
  InsightsOverviewResult,
  InsightsTokenTotals,
  ModelPricingEntry,
} from '@deepseek-ai/dsh-session-insights'

export const SESSION: SessionId = brandString<SessionId>('session-a')

export const ZERO_TOKENS: InsightsTokenTotals = {
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWriteLongTokens: 0,
  totalPromptTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

export const OVERVIEW: InsightsOverviewResult = {
  fromDay: '2026-01-01',
  toDay: '2026-01-07',
  kpis: {
    ...ZERO_TOKENS,
    estimatedCostUsd: null,
    pricedRequests: 0,
    unpricedRequests: 0,
    unpricedModels: [],
    activeDays: 0,
    currentStreak: 0,
    longestStreak: 0,
    sessionCount: 0,
    requestCount: 0,
    turns: 0,
    steps: 0,
    avgTtftMs: null,
    avgTps: null,
    compactionCount: 0,
    pruneCount: 0,
    shadowedTokens: 0,
  },
  heatmap: [],
  dailySeries: [],
  byModel: [],
  byWorkspace: [],
  topSessions: [],
  extensions: [],
}

export const DAYS: InsightsDaySessionsResult = { day: '2026-01-07', sessions: [] }

export const INSPECTION: ContextInspectionResult = {
  sessionId: SESSION,
  provider: null,
  model: null,
  pressure: { pressureTokens: null, projectedTokens: null, contextWindow: null, occupancyPercent: null },
  breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0, heuristic: true },
  systemSections: [],
  tools: [],
  largestItems: [],
  compactions: [],
  extensions: [],
}

export const FLEET: FleetLineageResult = {
  targetSessionId: SESSION,
  root: {
    sessionId: SESSION,
    parentSessionId: null,
    title: null,
    createdAt: 0,
    cwd: null,
    live: true,
    isTarget: true,
    tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    cacheHitRate: null,
    contextPressure: { pressureTokens: null, projectedTokens: null, contextWindow: null, occupancyPercent: null },
    stats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0 },
    costSummary: { totalUsd: null, unpricedRequests: 0, byModel: [] },
    children: [],
  },
  rollup: { agentCount: 1, liveCount: 1, tokens: ZERO_TOKENS, estimatedCostUsd: null, unpricedRequests: 0, turns: 0, steps: 0 },
}

export const PRICING: readonly ModelPricingEntry[] = [
  { key: 'test:model', provider: 'test', model: 'model', sourceKind: 'user-override', rates: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
]
