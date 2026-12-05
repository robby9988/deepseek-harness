/** Shared Session snapshot normalization, fixture, and profile-patch helpers. */

export {
  redactSessionSnapshotIds,
} from './identity.ts'
export { REPLAY_CREDENTIAL_ENV, snapshotSpillRoot, type HarvestedLog } from './runtime.ts'
export { materializeProfilePatch } from './profile-patch.ts'
export {
  extractSnapshotSpillPaths,
  normalizeSessionFormatMetadata,
  normalizeSessionLog,
  normalizeSessionSnapshot,
  normalizeSessionSnapshots,
  normalizeStdout,
  scrubModelRequestBulk,
  scrubSessionSnapshot,
  scrubSystemPrompts,
  scrubToolSchemas,
  tokenizeSessionFixtureCwd,
  type CwdPathMode,
  type NormalizeContext,
  type NormalizeOptions,
} from './normalize.ts'
export {
  parseSnapshotManifest,
  writesCurrentSessionFixtures,
  type SnapshotHeaderManifest,
  type SnapshotInputAttachment,
  type SnapshotInputManifest,
  type SnapshotManifest,
  type SnapshotPermission,
  type SnapshotPlatform,
  type SnapshotProfile,
  type SnapshotRecording,
  type SnapshotReplayManifest,
  type SnapshotSessionReference,
  type SnapshotSessionFormatCoverage,
  type SnapshotSessionFormatManifest,
  type SnapshotSessionWriteMode,
  type SnapshotWorkspaceManifest,
} from './manifest.ts'
export {
  assertPersistedSessionVersion,
  assertSessionFixtureVersion,
  latestPersistedSessionPaths,
  parsePersistedSessionFilename,
  parseSessionFixtureName,
  persistedSessionFilename,
  sessionFixtureFiles,
  sessionFixtureName,
  sessionFixtureNames,
  sessionHeaderVersion,
  writerSnapshotName,
  type PersistedSessionFile,
  type SessionFixtureFile,
} from './session-files.ts'
export {
  formatSystemPromptSnapshot,
  formatToolSchemasSnapshot,
  fixtureContext,
  headerChangeCount,
  normalizedHeaders,
  normalizedSystemPrompts,
  normalizedToolSchemas,
  parseSystemPromptSnapshot,
  parseToolSchemasSnapshot,
  refreshFixtureReplacements,
  reconcileCatalogCreationTimes,
  restorePinnedToolSchemas,
  stabilizeFixtureMessageIds,
  stabilizeRefreshLog,
  systemPromptPrecedesRequests,
} from './suite.ts'
export {
  captureExpectedWorkspaceSnapshot,
  captureWorkspaceSnapshot,
  EMPTY_WORKSPACE_MARKER,
  type CaptureWorkspaceSnapshotOptions,
  type WorkspaceBinaryFileSnapshot,
  type WorkspaceEmptyDirectorySnapshot,
  type WorkspaceSnapshotEntry,
  type WorkspaceSymlinkSnapshot,
  type WorkspaceTextFileSnapshot,
} from './workspace.ts'
