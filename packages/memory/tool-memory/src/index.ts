/**
 * Function plugin providing KV-cache-safe baseline memory injection, dual-track
 * background auto-extraction, static prompt guidance, and four memory tools.
 *
 * @module @deepseek-ai/dsh-tool-memory
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-memory'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { MemoryAutoExtractor, type AutoExtractOptions } from './extractor.ts'
import { memoryBaselineProjectionDefinition } from './projection.ts'
import { createMemoryTools } from './tools.ts'

/** Cordis plugin name. */
export const name = 'tool-memory'

/** Services required before this plugin activates. */
export const inject = [
  'agents',
  'memory',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'workingDirectory',
]

/** Optional background extraction configuration. */
export interface AutoExtractConfig {
  /** Enable background extraction on compaction and idle turn intervals (default `true`). */
  enabled?: boolean
  /** Minimum completed turns between idle-triggered extractions (default `6`). */
  everyTurns?: number
  /** Minimum transcript length before invoking the extractor model (default `800`). */
  minTranscriptChars?: number
  /** Explicit provider route override; empty reuses the session's last answered route. */
  provider?: string
  /** Explicit model id override; empty reuses the session's last answered route. */
  model?: string
  /** Max output tokens allocated to the extraction request (default `1024`). */
  maxTokens?: number
}

/** Plugin configuration for `@deepseek-ai/dsh-tool-memory`. */
export interface Config {
  /** Inject the frozen `MEMORY.md` baseline once per session and after compaction (default `true`). */
  injectBaseline?: boolean
  /** Hard upper bound on `memory_search` results (default `10`). */
  maxSearchResults?: number
  /** Background auto-extraction settings. */
  autoExtract?: AutoExtractConfig
}

/** Schemastery config schema for Loader validation. */
export const Config: Schema<Config> = Schema.object({
  injectBaseline: Schema.boolean().default(true).description('Inject frozen baseline memory once per session and after compaction.'),
  maxSearchResults: Schema.number().default(10).description('Maximum hits returned by memory_search.'),
  autoExtract: Schema.object({
    enabled: Schema.boolean().default(true),
    everyTurns: Schema.number().default(6),
    minTranscriptChars: Schema.number().default(800),
    provider: Schema.string().default(''),
    model: Schema.string().default(''),
    maxTokens: Schema.number().default(1024),
  }).default({}),
})

const STATIC_GUIDANCE = [
  'Persistent memory tools are available: `memory_search`, `memory_read`, `memory_write`, and `memory_delete`.',
  'Frozen baseline memory entries may appear once at session start or after compaction; treat `[stale: ...]` entries as unverified and check the underlying files before relying on them.',
  'Use `memory_write` only for durable cross-session facts (user preferences, explicit corrections, stable project conventions, external references). Do not store transient errors, ports, session ids, or temporary progress notes.',
].join('\n')

/** Validate a positive integer config field. */
function assertPositiveInt(label: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`tool-memory: ${label} must be a safe integer >= 1, got ${String(value)}`)
  }
  return value
}

/**
 * Mount the `memoryBaseline` projection, baseline injector, static prompt section,
 * four memory tools, and dual-track background extractor.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const injectBaseline = config.injectBaseline ?? true
  const maxSearchResults = assertPositiveInt('maxSearchResults', config.maxSearchResults ?? 10)
  const rawAuto = config.autoExtract ?? {}
  const autoExtract: AutoExtractOptions = {
    enabled: rawAuto.enabled ?? true,
    everyTurns: assertPositiveInt('autoExtract.everyTurns', rawAuto.everyTurns ?? 6),
    minTranscriptChars: assertPositiveInt('autoExtract.minTranscriptChars', rawAuto.minTranscriptChars ?? 800),
    provider: rawAuto.provider ?? '',
    model: rawAuto.model ?? '',
    maxTokens: assertPositiveInt('autoExtract.maxTokens', rawAuto.maxTokens ?? 1024),
  }

  const projection = await ctx.sessionProjections.register(memoryBaselineProjectionDefinition)

  ctx.systemPrompt.section({
    name: 'tool:memory',
    order: ctx.systemPrompt.getSectionOrder('TOOL_MEMORY'),
    interpolate: false,
    text: STATIC_GUIDANCE,
    retirement: 'Persistent memory tools are no longer available in this session.',
  })

  const checkedBaselines = new WeakMap<Session, { compactionSeq: number; memoryVersion: number }>()
  let localMemoryVersion = 0
  const bumpLocalVersion = (): void => {
    localMemoryVersion += 1
  }
  const readMemoryVersion = (): number => {
    const provider = ctx.memory as { version?: number }
    return typeof provider.version === 'number' ? provider.version : /* v8 ignore next -- non-local providers omit version */ localMemoryVersion
  }

  for (const tool of createMemoryTools(ctx, maxSearchResults, bumpLocalVersion)) {
    ctx.tools.register(tool)
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (!injectBaseline || decision.kind === 'reject') return decision
    const state = projection.stateOf(agent.session)
    if (!state.needsBaseline) return decision
    const memoryVersion = readMemoryVersion()
    const prevCheck = checkedBaselines.get(agent.session)
    if (
      prevCheck !== undefined
      && prevCheck.compactionSeq === state.lastCompactionSeq
      && prevCheck.memoryVersion === memoryVersion
    ) {
      return decision
    }
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    const snapshot = await ctx.memory.buildBaseline(cwd, signal)
    if (snapshot.text.length === 0) {
      checkedBaselines.set(agent.session, {
        compactionSeq: state.lastCompactionSeq,
        memoryVersion: readMemoryVersion(),
      })
      return decision
    }
    const reminder = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<system-reminder>',
          'The following persistent memory index is a frozen session baseline. Verify any entry marked `[stale: ...]` before acting on it. Use `memory_search`/`memory_read` for details and `memory_write`/`memory_delete` to update.',
          '',
          snapshot.text,
          '</system-reminder>',
        ].join('\n'),
      }],
      source: {
        kind: 'memory-baseline',
        form: 'instructions',
        baseline: true,
        workspaceKey: snapshot.workspaceKey,
        digest: snapshot.digest,
        entryCount: snapshot.userEntryIds.length + snapshot.projectEntryIds.length,
      },
    })
    return {
      ...decision,
      messages: [reminder, ...decision.messages],
    }
  })

  const extractor = new MemoryAutoExtractor(ctx, autoExtract, projection)
  extractor.mount()
}
