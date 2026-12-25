/**
 * SQLite schema of the disposable session-insights index: the ownership
 * guard that refuses foreign or canonical databases, the persisted read-model
 * tables, and the connection-local TEMP mirrors whose live-session rows
 * shadow the persisted rows of the same session id through the `all_*` views.
 *
 * @module @deepseek-ai/dsh-session-insights/schema
 */

import type { DatabaseSync } from 'node:sqlite'
import { mkdir, open, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { InsightsError } from './error.ts'
import type { InsightsJournalMode } from './types.ts'

/** Current derived-index schema version. Incompatible versions reset in place. */
export const SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION = 1

/** SQLite application id protecting unrelated databases from derived resets (`DSHI`). */
export const SESSION_INSIGHTS_SQLITE_APPLICATION_ID = 0x44534849

/** Columns shared by `persisted_sessions` and `temp.live_sessions`. */
const SESSION_COLUMNS = `
  id             TEXT PRIMARY KEY,
  revision       TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  cwd            TEXT,
  parent_session TEXT,
  title          TEXT,
  turns          INTEGER NOT NULL,
  steps          INTEGER NOT NULL,
  llm_ms         INTEGER NOT NULL,
  tool_ms        INTEGER NOT NULL,
  ttft_ms        INTEGER NOT NULL,
  ttft_steps     INTEGER NOT NULL,
  decode_ms      INTEGER NOT NULL,
  decode_tokens  INTEGER NOT NULL`

/** Columns shared by `persisted_buckets` and `temp.live_buckets`. */
const BUCKET_COLUMNS = `
  session_id        TEXT NOT NULL,
  day               TEXT NOT NULL,
  provider          TEXT NOT NULL,
  model             TEXT NOT NULL,
  time_slot         TEXT NOT NULL,
  prompt_band       TEXT NOT NULL,
  uncached_input    INTEGER NOT NULL,
  output_tokens     INTEGER NOT NULL,
  cache_read        INTEGER NOT NULL,
  cache_write       INTEGER NOT NULL,
  cache_write_long  INTEGER NOT NULL,
  requests          INTEGER NOT NULL,
  PRIMARY KEY (session_id, day, provider, model, time_slot, prompt_band)`

/** Columns shared by `persisted_compactions` and `temp.live_compactions`. */
const COMPACTION_COLUMNS = `
  session_id       TEXT NOT NULL,
  day              TEXT NOT NULL,
  compaction_count INTEGER NOT NULL,
  prune_count      INTEGER NOT NULL,
  shadowed_tokens  INTEGER NOT NULL,
  PRIMARY KEY (session_id, day)`

const DERIVED_USER_TABLES = new Set(['persisted_sessions', 'persisted_buckets', 'persisted_compactions'])

/**
 * Exclusively create a missing database file with owner-only permissions.
 * Existing files keep their modes; any other filesystem failure propagates.
 * @param path - absolute path of the database file to create.
 */
async function createDatabaseFile(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    // v8 ignore next -- every host maps an existing file or directory to EEXIST; no other code is portable
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

function listUserTables(db: DatabaseSync): string[] {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all() as Array<{ name: string }>
  return rows.map(row => row.name)
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** The unified read-model row set: persisted rows of sessions that are not live, plus every live mirror row. */
function createUnifiedViews(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP VIEW all_sessions AS
      SELECT 0 AS live, s.* FROM persisted_sessions AS s
        WHERE s.id NOT IN (SELECT id FROM temp.live_sessions)
      UNION ALL
      SELECT 1 AS live, l.* FROM temp.live_sessions AS l;
    CREATE TEMP VIEW all_buckets AS
      SELECT b.* FROM persisted_buckets AS b
        WHERE b.session_id NOT IN (SELECT id FROM temp.live_sessions)
      UNION ALL
      SELECT * FROM temp.live_buckets;
    CREATE TEMP VIEW all_compactions AS
      SELECT c.* FROM persisted_compactions AS c
        WHERE c.session_id NOT IN (SELECT id FROM temp.live_sessions)
      UNION ALL
      SELECT * FROM temp.live_compactions;
  `)
}

const SQLITE_CORRUPT_CODES = new Set([11, 26])
const CORRUPTION_MESSAGE = /database disk image is malformed|file is not a database/iu

function isCorruptionError(error: unknown): boolean {
  /* v8 ignore next -- node:sqlite and fs always reject with Error instances */
  if (!(error instanceof Error)) return false
  if ('errcode' in error && typeof error.errcode === 'number' && SQLITE_CORRUPT_CODES.has(error.errcode)) return true
  return CORRUPTION_MESSAGE.test(error.message)
}

async function removeCorruptDatabaseFiles(path: string): Promise<void> {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      await unlink(file)
    } catch (error) {
      // v8 ignore next -- missing sidecar files are expected; other errors propagate
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

async function openOnce(actual: string, journalMode: InsightsJournalMode): Promise<DatabaseSync> {
  if (actual !== ':memory:') {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    await createDatabaseFile(actual)
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(actual)
  try {
    const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const userTables = listUserTables(db)
    if (applicationId !== 0 && applicationId !== SESSION_INSIGHTS_SQLITE_APPLICATION_ID) {
      throw new Error(`session-insights database at "${actual}" belongs to another application`)
    }
    if (applicationId === 0 && userTables.length > 0) {
      throw new Error(`session-insights database at "${actual}" is not an empty or recognized derived index`)
    }
    if (applicationId === SESSION_INSIGHTS_SQLITE_APPLICATION_ID) {
      const unknownTables = userTables.filter(name => !DERIVED_USER_TABLES.has(name))
      if (unknownTables.length > 0) {
        throw new Error(
          `session-insights database at "${actual}" has unrecognized user tables: ${unknownTables.join(', ')}`,
        )
      }
      if (version !== SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION) resetDerivedSchema(db, userTables)
    }
    // Mutating pragmas run only after the ownership checks above; journalMode is a validated closed union.
    db.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
    // The index is rebuilt from canonical Session data after power loss.
    if (journalMode === 'wal') db.exec('PRAGMA synchronous = NORMAL')
    ensurePersistentSchema(db)
    ensureTemporarySchema(db)
    createUnifiedViews(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Open, validate, and initialize the derived index. A file with another
 * application id, an unowned non-empty file, or unrecognized user tables is
 * refused before any mutating pragma runs; an owned file at another schema
 * version has its derived tables dropped and rebuilt; a corrupted file (along
 * with its `-wal` and `-shm` sidecars) is unlinked and rebuilt once.
 * @param path - dedicated derived-index path or `:memory:`; missing filesystem paths are created owner-only.
 * @param journalMode - validated SQLite journal mode.
 * @returns initialized database handle owned by the caller.
 * @throws {InsightsError} `INSIGHTS_DATABASE_FAILED` when the file is foreign, unowned, or cannot be rebuilt.
 */
export async function openInsightsDatabase(path: string, journalMode: InsightsJournalMode): Promise<DatabaseSync> {
  const actual = path === ':memory:' ? path : resolve(path)
  try {
    try {
      return await openOnce(actual, journalMode)
    } catch (error) {
      if (actual === ':memory:' || !isCorruptionError(error)) throw error
      await removeCorruptDatabaseFiles(actual)
      return await openOnce(actual, journalMode)
    }
  } catch (error) {
    throw new InsightsError(
      `session-insights: opening the derived index at "${actual}" failed: ${String(error)}`,
      'INSIGHTS_DATABASE_FAILED',
      { cause: error },
    )
  }
}

function resetDerivedSchema(db: DatabaseSync, userTables: readonly string[]): void {
  for (const name of userTables) {
    db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`)
  }
  db.exec('PRAGMA user_version = 0')
}

function ensurePersistentSchema(db: DatabaseSync): void {
  db.exec(`PRAGMA application_id = ${SESSION_INSIGHTS_SQLITE_APPLICATION_ID}`)
  db.exec(`CREATE TABLE IF NOT EXISTS persisted_sessions (${SESSION_COLUMNS}) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS persisted_buckets (${BUCKET_COLUMNS}) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS persisted_compactions (${COMPACTION_COLUMNS}) STRICT`)
  db.exec(`PRAGMA user_version = ${SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION}`)
}

function ensureTemporarySchema(db: DatabaseSync): void {
  db.exec(`CREATE TEMP TABLE temp.live_sessions (${SESSION_COLUMNS}) STRICT`)
  db.exec(`CREATE TEMP TABLE temp.live_buckets (${BUCKET_COLUMNS}) STRICT`)
  db.exec(`CREATE TEMP TABLE temp.live_compactions (${COMPACTION_COLUMNS}) STRICT`)
}
