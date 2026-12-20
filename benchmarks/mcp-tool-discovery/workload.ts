/** Reviewed dimensions and dimensionless regression budget for MCP discovery requests. */

/** Modes measured against the same upstream schema collection. */
export type DiscoveryMode = 'eager' | 'on-demand' | 'search'

/** Fixed inputs; no environment variable changes the workload or its budget. */
export const WORKLOAD = {
  toolCount: 50,
  selectedRawName: 'report_07',
  selectedPublicName: 'mcp__bench__report_07',
  descriptionMaxLength: 160,
  searchPageSize: 20,
  searchMaxBytes: 16_384,
  maxSearchToEagerRatio: 0.25,
} as const
