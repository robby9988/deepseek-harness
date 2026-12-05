/**
 * Generic-job adaptation for pwsh process handles, shared with `dsh-tool-bash`
 * through `@deepseek-ai/dsh-shell`.
 *
 * @module @deepseek-ai/dsh-tool-pwsh/background
 */

export {
  processJob,
  processOutcome,
  processSources,
  ringDelta,
  type ProcessJobHooks,
} from '@deepseek-ai/dsh-shell'
