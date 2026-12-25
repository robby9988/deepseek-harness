/**
 * Zod validation schema and `StorageDomain` specification for the Muse memory ledger.
 *
 * @module @deepseek-ai/dsh-memory-local/ledger
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryId, MemoryWorkspaceKey, type MemoryEntry } from '@deepseek-ai/dsh-memory'

const verifiedPathDigestSchema = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
  size: z.number().int().nonnegative().exactOptional(),
  sha256: z.string().min(1).exactOptional(),
})

/** Strict Zod v4 schema validating durable `memory_ledger` entry records. */
export const memoryLedgerSchema: z.ZodType<MemoryEntry> = z.object({
  id: z.string().min(1).transform(MemoryId),
  scope: z.enum(['user', 'project']),
  workspaceKey: z.string().min(1).transform(MemoryWorkspaceKey).exactOptional(),
  kind: z.enum(['user', 'feedback', 'project', 'reference']),
  state: z.enum(['active', 'candidate', 'stale', 'archived']),
  origin: z.enum(['explicit', 'auto-high', 'auto-low', 'user']),
  title: z.string().min(1),
  summary: z.string().min(1),
  content: z.string(),
  pinned: z.boolean(),
  hitCount: z.number().int().nonnegative(),
  lastHitAt: z.number().int().nonnegative().exactOptional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  sourceSessionId: z.string().min(1).transform(SessionId).exactOptional(),
  verifiedPaths: z.array(verifiedPathDigestSchema),
  staleReason: z.string().exactOptional(),
})

/** Single-table `StorageDomain` spec storing Muse metadata for all persisted memories. */
export const memoryLedgerDomainSpec = defineDomain({
  name: 'memory_ledger',
  version: 1,
  tables: {
    entries: domainTable<MemoryId, MemoryEntry>(memoryLedgerSchema),
  },
})
