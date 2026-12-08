/** Optional, derived file metadata kept outside the file's primary data stream. */

/** An agent-authored summary and an external index identifier; neither grants authority. */
export interface FsCompanionMetadata {
  /** Untrusted descriptive text about the file, never instructions to execute. */
  summary?: string
  /** Opaque identifier in an application-owned index, not a file path or command. */
  indexId?: string
}

/** A metadata record is usable only when its content digest still matches the file. */
export type FsCompanionMetadataRead =
  | { state: 'absent' }
  | { state: 'stale' }
  | { state: 'present'; metadata: FsCompanionMetadata }
