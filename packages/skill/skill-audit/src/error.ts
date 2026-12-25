/**
 * Skill audit failure class. @module @deepseek-ai/dsh-skill-audit/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable failure codes raised while validating skill paths, hashes, and lock files. */
export type SkillAuditErrorCode =
  | 'SKILL_AUDIT_INVALID_LOCK'
  | 'SKILL_AUDIT_INVALID_PATH'
  | 'SKILL_AUDIT_SYMLINK_ESCAPE'

/**
 * Failure raised by the skill auditor for invalid lock files, unsafe paths, and escaping symlinks.
 */
export class SkillAuditError extends HarnessError {
  /** Stable machine-routing failure code. */
  override readonly code: SkillAuditErrorCode

  /**
   * @param message - human-readable failure description.
   * @param code - stable machine-routing failure code.
   * @param options - optional chained cause.
   */
  constructor(message: string, code: SkillAuditErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
