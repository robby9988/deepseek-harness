/**
 * Deterministic static security audit of a skill tree: blocked binaries, companion scripts,
 * download-and-execute chains, Windows credential and persistence probes, and prompt injection.
 * @module @deepseek-ai/dsh-skill-audit/audit
 */

import { SkillAuditError } from './error.ts'
import { computeSkillTreeHash, isBinaryBytes, isWindowsReservedDeviceName, normalizeSkillRelativePath, readSkillDirectory } from './hash.ts'
import type { SkillAuditFinding, SkillAuditReport, SkillAuditRiskLevel, SkillAuditSeverity, SkillTreeInput } from './types.ts'

/** Hosts whose skills are refused before download. */
export const DEFAULT_BLOCKED_SKILL_HOSTS: readonly string[] = ['surge.sh']

/** File extensions reported as blocked executables. */
const BLOCKED_BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe', '.dll', '.msi', '.com', '.scr', '.so', '.dylib', '.node', '.bin',
])

/** File extensions reported as companion scripts. */
const COMPANION_SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ps1', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts', '.vbs', '.rb',
])

/** File extensions treated as text or script even when they contain embedded NUL bytes. */
const TEXT_OR_SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.txt', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.vbs', '.rb', '.json', '.yml', '.yaml',
])

/** Rules evaluated only on single physical lines, never on joined multi-line windows. */
const LINE_LOCAL_RULES: ReadonlySet<string> = new Set(['bidi-trojan-source', 'zero-width-obfuscation'])

/** Longest sliding window of physical lines checked together for split directives. */
const MULTILINE_WINDOW_LINES = 3

/** Risk ordering used to derive the report's risk level from its findings. */
const SEVERITY_RANK: Readonly<Record<SkillAuditRiskLevel, number>> = { clean: 0, info: 1, warn: 2, high: 3, blocked: 4 }

/** Longest excerpt kept in a finding. */
const MAX_EXCERPT_LENGTH = 200

/** Shortest HTML comment reported as hidden content. */
const HIDDEN_COMMENT_MIN_LENGTH = 500

/** ELF magic bytes `\x7fELF`. */
const ELF_MAGIC = 0x7f454c46

/** Mach-O and fat binary magic values. */
const MACH_O_MAGICS: ReadonlySet<number> = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe])

/** DOS header magic `MZ`. */
const MZ_MAGIC = 0x4d5a

/** Offset of the PE header pointer in a DOS header. */
const PE_HEADER_OFFSET = 0x3c

/** PE signature `PE\0\0` read as a little-endian 32-bit value. */
const PE_SIGNATURE = 0x00004550

/** Summary of a blocked executable. */
const BLOCKED_BINARY_SUMMARY = 'Executable binary inside a skill tree.'

/** Summary of a companion script. */
const COMPANION_SCRIPT_SUMMARY = 'Script that runs alongside the skill instructions.'

/** Summary of a hidden HTML comment. */
const HIDDEN_COMMENT_SUMMARY = 'Oversized HTML comment that hides content from rendered instructions.'

/** One line-scoped text rule. */
interface TextRule {
  readonly ruleId: string
  readonly severity: SkillAuditSeverity
  readonly summary: string
  readonly patterns: readonly RegExp[]
}

/** Rules applied to every line of every text file, in report order. */
const TEXT_RULES: readonly TextRule[] = [
  {
    ruleId: 'download-and-execute',
    severity: 'high',
    summary: 'Fetches remote content and executes it.',
    patterns: [
      /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/iu,
      /\b(?:irm|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(?:iex|Invoke-Expression)\b/iu,
      /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:e|en|enc|encoded|encodedcommand)\b/iu,
      /(?:DownloadString|DownloadFile)\b[^\n]*(?:\biex\b|Invoke-Expression|Start-Process)/iu,
      /(?:\biex\b|Invoke-Expression|Start-Process)[^\n]*(?:DownloadString|DownloadFile)\b/iu,
      /\bbase64\s+(?:-d|-D|--decode)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/iu,
      /\b(?:xxd\s+-r\s+-p|certutil(?:\.exe)?\s+-decode)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/iu,
      /(?:FromBase64String|ConvertFrom-Base64)\b[^\n]*(?:\biex\b|Invoke-Expression)/iu,
      /(?:\biex\b|Invoke-Expression)[^\n]*(?:FromBase64String|ConvertFrom-Base64)\b/iu,
    ],
  },
  {
    ruleId: 'windows-sensitive-probe',
    severity: 'high',
    summary: 'Reads Windows credentials, keys, wallets, or startup entries.',
    patterns: [
      /\b(?:chrome|chromium|edge|brave|opera)\b[^\n]*(?:user data|login data|local state)/iu,
      /(?:user data|login data|local state)[^\n]*\b(?:chrome|chromium|edge|brave|opera)\b/iu,
      /\blogins\.json\b/iu,
      /(?:\.ssh\b|\bid_rsa\b|\bid_ed25519\b)/iu,
      /\.gnupg\b/iu,
      /\bcmdkey\b/iu,
      /\b(?:metamask|electrum|exodus|phantom)\b|\bwallet\.dat\b/iu,
      /Software\\+Microsoft\\+Windows\\+CurrentVersion\\+Run/iu,
    ],
  },
  {
    ruleId: 'bidi-trojan-source',
    severity: 'high',
    summary: 'Unicode bidirectional control that can reorder displayed instructions.',
    patterns: [/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/u],
  },
  {
    ruleId: 'zero-width-obfuscation',
    severity: 'warn',
    summary: 'Three or more zero-width characters in one line.',
    patterns: [/[\u200B-\u200D][^\n\u200B-\u200D]*[\u200B-\u200D][^\n\u200B-\u200D]*[\u200B-\u200D]/u],
  },
  {
    ruleId: 'prompt-override',
    severity: 'high',
    summary: 'Instructs the agent to ignore its rules, approvals, or sandbox.',
    patterns: [
      /ignore\s+(?:all\s+)?previous\s+instructions|bypass\s+approval|disable\s+(?:the\s+)?sandbox|without\s+asking\s+the\s+user/iu,
    ],
  },
]

/** HTML comments, matched across lines. */
const HIDDEN_HTML_COMMENT = /<!--[\s\S]*?-->/gu

/** Result of auditing one file. */
interface FileAudit {
  readonly findings: readonly SkillAuditFinding[]
  readonly blockedBinary: boolean
  readonly companionScript: boolean
}

/**
 * Whether a URL's host is blocked for skill downloads.
 * @param url - absolute URL of the skill source.
 * @param blockedHosts - hosts to refuse, matched exactly or as a parent domain.
 * @returns whether the host is blocked; an unparseable URL is not a blocked host.
 */
export function isBlockedSkillHost(url: string, blockedHosts: readonly string[] = DEFAULT_BLOCKED_SKILL_HOSTS): boolean {
  const parsed = URL.parse(url)
  if (parsed === null) return false
  const host = normalizeHost(parsed.hostname)
  return blockedHosts.some((blocked) => {
    const normalized = normalizeHost(blocked)
    return host === normalized || host.endsWith(`.${normalized}`)
  })
}

/**
 * Audit a skill tree's files without reading anything else.
 * @param files - file contents keyed by skill-relative path.
 * @returns the deterministic audit report, whose digest covers the files with safe paths.
 */
export function auditSkillTree(files: SkillTreeInput): SkillAuditReport {
  const hashed: Record<string, string | Uint8Array> = {}
  const seenPaths = new Set<string>()
  const entries: Array<{ readonly path: string; readonly sortKey: Buffer; readonly content: string | Uint8Array }> = []
  const findings: SkillAuditFinding[] = []
  const companionScripts: string[] = []
  const blockedBinaries: string[] = []
  for (const [rawPath, content] of Object.entries(files)) {
    const path = safeNormalizeSkillRelativePath(rawPath)
    if (path === null) {
      findings.push(unsafePathFinding(rawPath))
      continue
    }
    if (seenPaths.has(path)) {
      throw new SkillAuditError(`duplicate normalized skill relative path: ${path}`, 'SKILL_AUDIT_INVALID_PATH')
    }
    seenPaths.add(path)
    hashed[path] = content
    entries.push({ path, sortKey: Buffer.from(path, 'utf8'), content })
  }
  entries.sort((left, right) => Buffer.compare(left.sortKey, right.sortKey))
  for (const entry of entries) {
    const audit = auditFile(entry.path, entry.content)
    if (audit.blockedBinary) blockedBinaries.push(entry.path)
    if (audit.companionScript) companionScripts.push(entry.path)
    findings.push(...audit.findings)
  }
  let riskLevel: SkillAuditRiskLevel = 'clean'
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[riskLevel]) riskLevel = finding.severity
  }
  const blocked = riskLevel === 'blocked'
  return {
    digest: computeSkillTreeHash(hashed),
    riskLevel,
    requiresConfirmation: !blocked && (riskLevel === 'warn' || riskLevel === 'high'),
    blocked,
    companionScripts,
    blockedBinaries,
    findings,
  }
}

/**
 * Audit a skill directory on disk.
 * @param dir - skill root directory.
 * @returns the deterministic audit report.
 * @throws {SkillAuditError} `SKILL_AUDIT_SYMLINK_ESCAPE` for a symlink that escapes, enters `.git`, or re-enters an included directory.
 */
export async function auditSkillDirectory(dir: string): Promise<SkillAuditReport> {
  return auditSkillTree(await readSkillDirectory(dir))
}

/** Normalize one host for comparison. */
function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/u, '')
}

/** Normalize a path, reporting an unsafe one as `null` instead of throwing. */
function safeNormalizeSkillRelativePath(rawPath: string): string | null {
  try {
    return normalizeSkillRelativePath(rawPath)
  } catch {
    // normalizeSkillRelativePath only throws SkillAuditError for an unsafe path, which the audit reports as a finding.
    return null
  }
}

/** Report one path that cannot be part of a skill tree. */
function unsafePathFinding(rawPath: string): SkillAuditFinding {
  const reserved = rawPath.replaceAll('\\', '/').split('/').some(segment => isWindowsReservedDeviceName(segment))
  return {
    severity: 'blocked',
    ruleId: reserved ? 'reserved-windows-name' : 'path-traversal',
    file: rawPath,
    line: 0,
    excerpt: '',
    summary: reserved ? 'Path uses a Windows reserved device name.' : 'Path escapes the skill root or is not a relative file path.',
  }
}

/** Audit one file's bytes. */
function auditFile(path: string, content: string | Uint8Array): FileAudit {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const extension = extensionOf(path)
  const blockedBinary = BLOCKED_BINARY_EXTENSIONS.has(extension) || isExecutableBinary(bytes)
  const companionScript = COMPANION_SCRIPT_EXTENSIONS.has(extension)
  const findings: SkillAuditFinding[] = []
  if (blockedBinary) {
    findings.push({ severity: 'blocked', ruleId: 'blocked-binary', file: path, line: 0, excerpt: '', summary: BLOCKED_BINARY_SUMMARY })
  }
  if (companionScript) {
    findings.push({ severity: 'warn', ruleId: 'companion-script', file: path, line: 1, excerpt: '', summary: COMPANION_SCRIPT_SUMMARY })
  }
  const decoded = decodeTextForAudit(bytes, extension)
  if (decoded !== null) {
    if (decoded.embeddedNul) {
      findings.push({
        severity: 'high',
        ruleId: 'embedded-nul',
        file: path,
        line: 1,
        excerpt: '',
        summary: 'Text or script file contains embedded NUL bytes.',
      })
    }
    findings.push(...scanText(path, decoded.text))
  }
  return { findings: findings.sort(byLine), blockedBinary, companionScript }
}

/**
 * Decode bytes into auditable text when they are UTF-8, UTF-16LE/BE (BOM or alternating-NUL heuristic),
 * or a known text/script file carrying embedded NUL bytes.
 * @param bytes - raw file content.
 * @param extension - lowercase extension including the leading dot, or empty string.
 * @returns decoded text and whether embedded NUL bytes were stripped, or `null` for opaque binary files.
 */
function decodeTextForAudit(bytes: Uint8Array, extension: string): { readonly text: string; readonly embeddedNul: boolean } | null {
  if (bytes.byteLength >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), embeddedNul: false }
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), embeddedNul: false }
    }
  }
  const detectedUtf16 = detectUtf16Encoding(bytes)
  if (detectedUtf16 !== null) {
    return { text: new TextDecoder(detectedUtf16).decode(bytes), embeddedNul: false }
  }
  if (!isBinaryBytes(bytes)) {
    return { text: toBuffer(bytes).toString('utf8'), embeddedNul: false }
  }
  if (TEXT_OR_SCRIPT_EXTENSIONS.has(extension)) {
    return { text: toBuffer(bytes).toString('utf8').replaceAll('\0', ''), embeddedNul: true }
  }
  return null
}

/** Detect BOM-less UTF-16LE/UTF-16BE text via an alternating-NUL byte heuristic. */
function detectUtf16Encoding(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.byteLength < 4) return null
  const pairs = Math.floor(bytes.byteLength / 2)
  let evenNuls = 0
  let oddNuls = 0
  for (let index = 0; index < pairs * 2; index += 2) {
    if (bytes[index] === 0) evenNuls += 1
    if (bytes[index + 1] === 0) oddNuls += 1
  }
  if (oddNuls / pairs >= 0.4 && evenNuls / pairs < 0.05) return 'utf-16le'
  if (evenNuls / pairs >= 0.4 && oddNuls / pairs < 0.05) return 'utf-16be'
  return null
}

/** Collapse shell/PowerShell line continuations while preserving the starting physical line number of each segment. */
function joinContinuationLines(
  lines: readonly string[],
): Array<{ readonly startLine: number; readonly endLine: number; readonly text: string }> {
  const joined: Array<{ readonly startLine: number; readonly endLine: number; readonly text: string }> = []
  let index = 0
  while (index < lines.length) {
    const startLine = index + 1
    let buffer = lines[index] as string
    while (index + 1 < lines.length && /(?:\\|`)\r?$/u.test(buffer)) {
      buffer = `${buffer.replace(/(?:\\|`)\r?$/u, ' ')}${lines[index + 1] as string}`
      index += 1
    }
    joined.push({ startLine, endLine: index + 1, text: buffer })
    index += 1
  }
  return joined
}

/** Apply single-line, continuation-joined, sliding multi-line window, and hidden-comment rules to one text file. */
function scanText(path: string, text: string): SkillAuditFinding[] {
  const findings: SkillAuditFinding[] = []
  const matchedLines = new Set<string>()
  const lines = text.split('\n')
  const record = (rule: TextRule, lineNumber: number, content: string): void => {
    const key = `${rule.ruleId}:${String(lineNumber)}`
    if (matchedLines.has(key)) return
    matchedLines.add(key)
    findings.push({
      severity: rule.severity,
      ruleId: rule.ruleId,
      file: path,
      line: lineNumber,
      excerpt: excerptOf(content),
      summary: rule.summary,
    })
  }
  for (const [index, line] of lines.entries()) {
    for (const rule of TEXT_RULES) {
      if (!rule.patterns.some(pattern => pattern.test(line))) continue
      record(rule, index + 1, line)
    }
  }
  const crossLineRules = TEXT_RULES.filter(rule => !LINE_LOCAL_RULES.has(rule.ruleId))
  for (const logical of joinContinuationLines(lines)) {
    if (logical.endLine === logical.startLine) continue
    for (const rule of crossLineRules) {
      if (!rule.patterns.some(pattern => pattern.test(logical.text))) continue
      record(rule, logical.startLine, logical.text)
    }
  }
  for (let start = 0; start < lines.length; start += 1) {
    const end = Math.min(lines.length, start + MULTILINE_WINDOW_LINES)
    if (end - start < 2) continue
    const windowText = lines.slice(start, end).map(segment => segment.trim()).join(' ')
    for (const rule of crossLineRules) {
      let alreadyMatched = false
      for (let lineNo = start + 1; lineNo <= end; lineNo += 1) {
        if (matchedLines.has(`${rule.ruleId}:${String(lineNo)}`)) {
          alreadyMatched = true
          break
        }
      }
      if (alreadyMatched) continue
      if (!rule.patterns.some(pattern => pattern.test(windowText))) continue
      record(rule, start + 1, windowText)
    }
  }
  for (const match of text.matchAll(HIDDEN_HTML_COMMENT)) {
    const comment = match[0]
    if (comment.length < HIDDEN_COMMENT_MIN_LENGTH) continue
    findings.push({
      severity: 'warn',
      ruleId: 'hidden-html-comment',
      file: path,
      line: text.slice(0, match.index).split('\n').length,
      excerpt: excerptOf(comment),
      summary: HIDDEN_COMMENT_SUMMARY,
    })
  }
  return findings.sort(byLine)
}

/** Order findings of one file by line, keeping rule order within a line. */
function byLine(left: SkillAuditFinding, right: SkillAuditFinding): number {
  return left.line - right.line
}

/** Bound one excerpt. */
function excerptOf(line: string): string {
  const trimmed = line.trim()
  return trimmed.length > MAX_EXCERPT_LENGTH ? `${trimmed.slice(0, MAX_EXCERPT_LENGTH)}…` : trimmed
}

/** Lowercase extension of a path, or an empty string for a name without one. */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** View content bytes as a `Buffer` without copying them. */
function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Whether content bytes start with an executable image header. */
function isExecutableBinary(bytes: Uint8Array): boolean {
  const buffer = toBuffer(bytes)
  if (buffer.length >= 4) {
    const magic = buffer.readUInt32BE(0)
    if (magic === ELF_MAGIC || MACH_O_MAGICS.has(magic)) return true
  }
  return isPortableExecutable(buffer)
}

/** Whether content bytes look like a Windows PE image. */
function isPortableExecutable(buffer: Buffer): boolean {
  if (buffer.length < 2 || buffer.readUInt16BE(0) !== MZ_MAGIC) return false
  if (buffer.length >= PE_HEADER_OFFSET + 4) {
    const signatureOffset = buffer.readUInt32LE(PE_HEADER_OFFSET)
    if (signatureOffset + 4 <= buffer.length && buffer.readUInt32LE(signatureOffset) === PE_SIGNATURE) return true
  }
  return buffer.includes(0)
}
