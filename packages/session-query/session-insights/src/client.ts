/**
 * Client-namespace projection of the session-insights domain: a pure
 * re-export of the package's types outlet. Client code imports ONLY the
 * client namespace (repo discipline), so `./client` serves the same
 * single-source content `./types` serves to host consumers.
 *
 * @module @deepseek-ai/dsh-session-insights/client
 */

export type * from './types.ts'
