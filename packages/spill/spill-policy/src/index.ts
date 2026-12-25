/**
 * Token-budgeted tool content with recoverable text and image addresses, plus
 * optional lossless terminal cleanup and structure-aware output compaction.
 * Post-execute policies settle before retention; canonical program values
 * remain intact. Missing recovery storage or image pricing keeps the original
 * content and reports the reason through the logger.
 * @module @deepseek-ai/dsh-spill-policy
 */
import type {} from '@deepseek-ai/dsh-tool-registry-ptc'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ImageBlock, LlmImageRequestPrice, ToolCallId } from '@deepseek-ai/dsh-llm'
import { estimateContent } from '@deepseek-ai/dsh-token-meter/estimate'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-fs'
import type { SpillPolicyExec } from './types.ts'
import {
  resolveCompactionConfig,
  type CompactionStrategiesConfig,
  type OutputCompactionConfig,
  type ResolvedCompactionConfig,
} from './compact/config.ts'
import {
  countTextBytes,
  formatCompactionBanner,
  mergeAdjacentText,
  prepareContent,
} from './compact/pipeline.ts'
import { formatSpillNotice } from './notice.ts'
import { retainContent } from './retention.ts'
import type { RetainableBlock } from './retention.ts'

export type { SpillPolicyExec } from './types.ts'
export type { CompactionStrategiesConfig, OutputCompactionConfig } from './compact/config.ts'

/** Optional result-retention and structure-aware compaction configuration. */
export interface Config {
  /** Maximum estimated tokens in a retained result, including image descriptors and omission notices. Omitted disables retention. */
  maxInlineTokens?: number
  /** Optional terminal-control cleanup and structure-aware compaction applied before head/tail retention. */
  compaction?: OutputCompactionConfig
}

/** Cordis plugin identity. */
export const name = 'spill-policy'
/** Tools own both model-facing results and PTC dispatch logs. */
export const inject = ['tools']

const compactionStrategiesSchema: z<CompactionStrategiesConfig> = z.object({
  gitDiff: z.boolean().default(true),
  testOutput: z.boolean().default(true),
  json: z.boolean().default(true),
  duplicateLines: z.boolean().default(true),
})

const compactionSchema: z<OutputCompactionConfig> = z.object({
  enabled: z.boolean().default(false),
  stripTerminalControl: z.boolean().default(false),
  minBytes: z.number().default(4096),
  minSavingsRatio: z.number().default(0.3),
  jsonMaxArrayItems: z.number().default(6),
  jsonMaxStringChars: z.number().default(512),
  diffMaxHunkLines: z.number().default(120),
  duplicateMinRepeat: z.number().default(3),
  strategies: compactionStrategiesSchema.default({}),
})

export const Config: z<Config> = z.object({
  maxInlineTokens: z.number(),
  compaction: compactionSchema.default({}),
})

/** Narrow the model's ordered content without rewriting unsupported blocks. */
function retainable(content: readonly ContentBlock[]): content is RetainableBlock[] {
  return content.every(block => block.type === 'text' || block.type === 'image')
}

const GAP = { type: 'text', text: '\n\n[...]\n\n' } as const

/**
 * Mount token retention and optional structure-aware compaction for accepted
 * tool results and PTC log copies.
 * @param ctx - tool registry and optional pricing, filesystem, attachment, and spill services.
 * @param config - maximum estimated result tokens and optional compaction settings; omitting `maxInlineTokens` disables the plugin.
 */
export function apply(ctx: Context, config: Config): void {
  const compaction: ResolvedCompactionConfig = resolveCompactionConfig(config.compaction)
  const cap = config.maxInlineTokens
  if (cap === undefined) return
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw new Error(`spill-policy: maxInlineTokens must be a non-negative integer (got ${cap})`)
  }
  const maxTokens = cap

  /** Price actual request images and their accompanying descriptor text. */
  function pricing(exec: ToolExecution, images: ImageBlock[]): (block: RetainableBlock) => number {
    const costs = new Map<ImageBlock, number>()
    if (images.length > 0) {
      const routed = exec.agent?.session.requestHeader()?.config
      const provider = routed?.provider ?? exec.agent?.options.provider
      const model = routed?.model ?? exec.agent?.options.model
      const calculator = provider === undefined || model === undefined
        ? undefined
        : ctx.get('llm')?.imageRequestPricing(provider, model)
      if (calculator === undefined) throw new Error('the current model has no image token calculator')
      const prices = calculator.priceImages(images)
      if (prices.length !== images.length) throw new Error('image token calculator returned an inconsistent occurrence count')
      for (const [index, image] of images.entries()) {
        const cost = prices[index] as LlmImageRequestPrice
        costs.set(image, cost.visualTokens + estimateContent([{ type: 'text', text: cost.text }]))
      }
    }
    return block => block.type === 'image' ? costs.get(block) as number : estimateContent([block])
  }

  /** Full ordered text with an execution-readable attachment path at each image position. */
  function fullText(content: RetainableBlock[]): string {
    return content.map((block) => {
      if (block.type === 'text') return block.text
      const attachments = ctx.get('attachments')
      const fs = ctx.get('fs')
      const access = attachments === undefined || fs === undefined ? undefined : resolveImageAttachmentAccess(
        attachments, path => fs.processPathFromHostPath(path), block.attachment)
      if (access === undefined) throw new Error(`image ${block.attachment.attachmentId} has no readable attachment path`)
      return `\n[Image: ${JSON.stringify(access.readonlyPath)}; ${block.attachment.mediaType}; ${block.attachment.width}x${block.attachment.height}. Use read_image to view it.]\n`
    }).join('')
  }

  /** Recoverably compact and bound one display copy; failures leave original tool content visible. */
  async function bound(
    exec: ToolExecution, content: ContentBlock[], toolName: string, callId: ToolCallId, label: 'result' | 'dispatch',
  ): Promise<ContentBlock[] | undefined> {
    if (!retainable(content)) return undefined
    try {
      const prepared = prepareContent(content, compaction)
      const images = prepared.candidate.filter((block): block is ImageBlock => block.type === 'image')
      const price = pricing(exec, images)
      const candidateTokens = prepared.candidate.reduce((total, block) => total + price(block), 0)

      if (!prepared.compacted && candidateTokens <= maxTokens) {
        return prepared.cleanedChanged ? prepared.cleaned : undefined
      }

      const owner = (exec as SpillPolicyExec).agent?.session.header.id
      if (owner === undefined) throw new Error(`no session owner for ${toolName} ${label}`)
      const spillStore = ctx.get('spillStore')
      if (spillStore === undefined) throw new Error('no ctx.spillStore backend loaded')

      // Persist the full raw original at most once; both inline compaction and head/tail fallback cite this ref.
      const ref: SpillRef = await spillStore.saveText({
        owner: { sessionId: owner }, source: { kind: 'tool', toolName, callId, label },
        suggestedName: `${toolName}.txt`, content: fullText(content),
      })
      const notice = (bytes: number, count: number): Extract<RetainableBlock, { type: 'text' }> => ({
        type: 'text', text: formatSpillNotice({ kind: 'exact', count: bytes }, ref, count),
      })
      const banner = prepared.compacted
        ? formatCompactionBanner(prepared.strategies, prepared.rawTextBytes, prepared.candidateTextBytes)
        : undefined

      if (banner !== undefined) {
        const omittedBytes = Math.max(0, prepared.rawTextBytes - prepared.candidateTextBytes)
        const inlineFooter = notice(omittedBytes, 0)
        const inlineResult = mergeAdjacentText([
          ...prepared.candidate,
          { type: 'text', text: `\n\n${banner}\n\n${inlineFooter.text}` },
        ])
        const inlineTokens = (inlineResult as RetainableBlock[]).reduce((total, block) => total + price(block), 0)
        if (inlineTokens <= maxTokens) {
          ctx.logger.debug(
            `spill-policy: compacted ${toolName} (${prepared.strategies.join(', ')}) ${prepared.rawTextBytes} -> ${prepared.candidateTextBytes} bytes`,
          )
          return inlineResult
        }
      }

      const worstNotice = notice(prepared.rawTextBytes, images.length)
      if (price(worstNotice) > maxTokens) throw new Error(`spill notice for ${toolName} exceeds maxInlineTokens`)
      const bannerCost = banner === undefined ? 0 : price({ type: 'text', text: `\n\n${banner}` })
      const reserved = price(GAP) + bannerCost + price({ type: 'text', text: `\n\n${worstNotice.text}` })
      const retained = retainContent(prepared.candidate, Math.max(0, maxTokens - reserved), price)
      const retainedTextBytes = countTextBytes([...retained.head, ...retained.tail])
      const omittedBytes = Math.max(0, prepared.rawTextBytes - retainedTextBytes)
      const footer = notice(omittedBytes, retained.omittedImages)
      const suffix = banner === undefined ? `\n\n${footer.text}` : `\n\n${banner}\n\n${footer.text}`
      const result = retained.head.length + retained.tail.length === 0
        ? [footer]
        : [...retained.head, GAP, ...retained.tail, { type: 'text' as const, text: suffix }]
      return mergeAdjacentText(result)
    } catch (error: unknown) {
      ctx.logger.warn(`spill-policy: ${String(error)}; keeping the inline content`)
      return undefined
    }
  }

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || exec.name === 'read') return decision
    const content = decision.content ?? result.content
    const hasImages = content.some(block => block.type === 'image')
    // Text-only PTC bindings retain their asynchronous log-only spill path.
    if (exec.parent !== undefined && !hasImages) return decision
    const retained = await bound(exec, content, exec.name, exec.callId, exec.parent === undefined ? 'result' : 'dispatch')
    if (retained === undefined) return decision
    const additionalContexts = [...decision.additionalContexts ?? []]
    if (exec.parent !== undefined && !result.isError && hasImages && !retained.some(block => block.type === 'image')) {
      additionalContexts.push(createUserMessage({ content: retained, source: { kind: 'ptc-mode' } }))
    }
    return {
      kind: 'accept', content: retained,
      ...additionalContexts.length > 0 ? { additionalContexts } : {},
    }
  }, { prepend: true })

  ctx.on('tools/ptc-dispatch-log', async (dispatch, next): Promise<ContentBlock[]> => {
    const content = await next()
    return await bound(dispatch.exec, content, dispatch.name, dispatch.subCallId, 'dispatch') ?? content
  }, { prepend: true })
}
