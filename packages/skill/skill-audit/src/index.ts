/**
 * Public entry point: v2 skill tree hashing, the `skills-lock.json` version 2 codec, and the
 * deterministic static security audit.
 * @module @deepseek-ai/dsh-skill-audit
 */

export { DEFAULT_BLOCKED_SKILL_HOSTS, auditSkillDirectory, auditSkillTree, isBlockedSkillHost } from './audit.ts'
export { SkillAuditError, type SkillAuditErrorCode } from './error.ts'
export {
  computeSkillFileHash,
  computeSkillFolderHash,
  computeSkillTreeHash,
  detectSkillPackGuides,
  isBinaryBytes,
  isWindowsReservedDeviceName,
  normalizeSkillRelativePath,
  readSkillDirectory,
} from './hash.ts'
export { parseSkillsLock, stringifySkillsLock } from './lock.ts'
export type {
  SkillAuditFinding,
  SkillAuditReport,
  SkillAuditRiskLevel,
  SkillAuditSeverity,
  SkillLockEntry,
  SkillLockSourceType,
  SkillsLockFile,
  SkillTreeInput,
} from './types.ts'
