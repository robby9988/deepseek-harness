/**
 * Model-facing result rendering for the pwsh tool.
 * Re-exported from `@deepseek-ai/dsh-shell` so `dsh-tool-pwsh` shares the
 * exact same marker and rendering contract as `dsh-tool-bash`.
 *
 * @module @deepseek-ai/dsh-tool-pwsh/render
 */

export {
  parseExitStatus,
  renderJobRead as renderPwshJobRead,
  renderPromoted as renderPwshPromoted,
  renderShellResult as renderPwshResult,
  type ParsedExitStatus,
  type RenderableShellResult as RenderablePwshResult,
} from '@deepseek-ai/dsh-shell'
