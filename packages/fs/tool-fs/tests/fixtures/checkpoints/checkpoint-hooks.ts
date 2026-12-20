import type { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'

export const name = 'checkpoint-fixture-hooks'
export const inject = ['fs']

/** Fix only nondeterministic checkpoint identifiers and timestamps for recorded turns. */
export function apply(ctx: Context): void {
  if (!(ctx.fs instanceof LocalFileSystem)) throw new Error('Checkpoint fixture requires the real local filesystem provider')
  let ordinal = 0
  ctx.fs.checkpointInternals.id = () => `00000000-0000-4000-8000-${String(++ordinal).padStart(12, '0')}`
  ctx.fs.checkpointInternals.now = () => 1_700_000_000_000
}
