/** Common runtime facts shared by the SDK and headless snapshot adapters. */
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'

/**
 * Credential environment every keyless replay layers under its scenario environment. Shipped
 * profiles offer `web_search` only while a DeepSeek search key is configured and recordings ran
 * with a real key, so a replay supplies a placeholder instead of whatever the runner exports.
 */
export const REPLAY_CREDENTIAL_ENV: Readonly<Record<string, string>> = { DEEPSEEK_API_KEY: 'snapshot-replay-key' }

/** One harvested session log plus the identifying facts off its header line. */
export interface HarvestedLog {
  /** The recorded session id (header `id`). */
  id: string
  /** Session creation time (header `createdAt`) — the child-ordering key. */
  createdAt: number
  /** The creating session id, if this log is a subagent child or side conversation (header `parentSession`). */
  parentSession?: string
  /** The full `.jsonl` file content. */
  content: string
}

/**
 * Derive the stable, fixed-length logical spill prefix; never allocate files here.
 * Windows uses a two-character-shorter root because drive resolution adds its drive prefix.
 * @param fixtureFile - The scenario fixture whose parent directory provides the stable identity.
 * @param platform - the host platform, injectable for unit coverage.
 * @returns the root-relative snapshot spill directory.
 */
export function snapshotSpillRoot(
  fixtureFile: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const scenario = basename(dirname(fixtureFile))
  const key = createHash('sha256').update(scenario).digest('hex').slice(0, 9)
  const root = platform === 'win32' ? '/t' : '/tmp'
  return `${root}/dsh-acp-snap-${key}`
}
