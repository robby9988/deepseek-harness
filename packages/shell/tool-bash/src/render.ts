/**
 * Model-facing result rendering for the bash tool.
 * Re-exported from `@deepseek-ai/dsh-shell` to keep `../src/render.ts` a single
 * import root for bash-tool consumers.
 *
 * @module @deepseek-ai/dsh-tool-bash/render
 */

export {
  parseExitStatus,
  renderJobRead,
  renderPromoted,
  renderShellResult as renderResult,
  type ParsedExitStatus,
} from '@deepseek-ai/dsh-shell'
